import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams
} from "child_process";
import * as vscode from "vscode";

const CONFIG_SECTION = "picoUeHelper";
const IS_WINDOWS = process.platform === "win32";
const IS_MACOS = process.platform === "darwin";
const AUTO_DISMISS_MESSAGE_MS = 3000;
const LOG_MONITOR_POLL_INTERVAL_MS = 1500;
const LOG_MONITOR_TAIL_BYTES = 16 * 1024;
const UNREAL_TRACE_RECORDER_PORT = 1981;
const UNREAL_TRACE_STORE_PORT = 1989;

const WINDOWS_BUILD_SCRIPT_RELATIVE_PATH = path.join(
  "Engine",
  "Build",
  "BatchFiles",
  "Build.bat"
);
const MAC_BUILD_SCRIPT_RELATIVE_PATH = path.join(
  "Engine",
  "Build",
  "BatchFiles",
  "Mac",
  "Build.sh"
);
const WINDOWS_RUN_UAT_RELATIVE_PATH = path.join(
  "Engine",
  "Build",
  "BatchFiles",
  "RunUAT.bat"
);
const MAC_RUN_UAT_RELATIVE_PATH = path.join(
  "Engine",
  "Build",
  "BatchFiles",
  "RunUAT.sh"
);
const WINDOWS_UNREAL_EDITOR_RELATIVE_PATH = path.join(
  "Engine",
  "Binaries",
  "Win64",
  "UnrealEditor.exe"
);
const WINDOWS_UNREAL_EDITOR_CMD_RELATIVE_PATH = path.join(
  "Engine",
  "Binaries",
  "Win64",
  "UnrealEditor-Cmd.exe"
);
const MAC_UNREAL_EDITOR_RELATIVE_PATH = path.join(
  "Engine",
  "Binaries",
  "Mac",
  "UnrealEditor.app"
);
const MAC_UNREAL_EDITOR_CMD_RELATIVE_PATH = path.join(
  "Engine",
  "Binaries",
  "Mac",
  "UnrealEditor-Cmd"
);
const WINDOWS_UNREAL_TRACE_SERVER_RELATIVE_PATH = path.join(
  "Engine",
  "Binaries",
  "Win64",
  "UnrealTraceServer.exe"
);
const WINDOWS_UNREAL_INSIGHTS_RELATIVE_PATH = path.join(
  "Engine",
  "Binaries",
  "Win64",
  "UnrealInsights.exe"
);
const MAC_UNREAL_TRACE_SERVER_RELATIVE_PATHS = [
  path.join("Engine", "Binaries", "Mac", "UnrealTraceServer"),
  path.join(
    "Engine",
    "Binaries",
    "Mac",
    "UnrealTraceServer.app",
    "Contents",
    "MacOS",
    "UnrealTraceServer"
  )
];
const MAC_UNREAL_INSIGHTS_RELATIVE_PATHS = [
  path.join(
    "Engine",
    "Binaries",
    "Mac",
    "UnrealInsights.app",
    "Contents",
    "MacOS",
    "UnrealInsights"
  ),
  path.join("Engine", "Binaries", "Mac", "UnrealInsights")
];
const WINDOWS_SETUP_ANDROID_RELATIVE_PATH = path.join(
  "Engine",
  "Extras",
  "Android",
  "SetupAndroid.bat"
);
const MAC_SETUP_ANDROID_RELATIVE_PATH = path.join(
  "Engine",
  "Extras",
  "Android",
  "SetupAndroid.command"
);
const MAC_SETUP_ANDROID_SH_RELATIVE_PATH = path.join(
  "Engine",
  "Extras",
  "Android",
  "SetupAndroid.sh"
);

type AndroidConfig = {
  platformVersion: string;
  buildToolsVersion: string;
  cmakeVersion: string;
  ndkVersion: string;
  sdkRoot: string;
  androidHome: string;
  ndkRoot: string;
  javaHome: string;
  engineRoot: string;
  setupBatPath: string;
};

type AndroidVersionRequirements = {
  platformVersion: string;
  buildToolsVersion: string;
  cmakeVersion: string;
  ndkVersion: string;
};

type AndroidResolvedEnvironment = {
  sdkRoot: string;
  androidHome: string;
  ndkRoot: string;
  javaHome: string;
};

type AndroidConfigResolutionSource = "local-file" | "host-environment";

type AndroidConfigResolution = {
  config: AndroidConfig;
  source: AndroidConfigResolutionSource;
};

const LOCAL_CONFIG_FILE = ".pico-ue-helper.config.json";

type WorkspaceFolderEntry = {
  name?: string;
  path?: string;
};

type CodeWorkspaceFile = {
  folders?: WorkspaceFolderEntry[];
};

type UprojectFile = {
  EngineAssociation?: string;
};

type UpluginFile = {
  FriendlyName?: string;
  EngineVersion?: string;
  SupportedTargetPlatforms?: string[];
};

type RunningEditorState = {
  processId: number;
  matchedBy: "project" | "single";
};

type EditorProcessSnapshot = {
  processIds: number[];
  projectMatch?: RunningEditorState;
};

type ManagedOperationKind =
  | "generate-project"
  | "setup-android-sdk"
  | "build-editor"
  | "build-android"
  | "package-android-apk"
  | "package-plugin";

type ManagedOperationState = "completed" | "failed" | "cancelled";

type ManagedOperationResult = {
  kind: ManagedOperationKind;
  state: ManagedOperationState;
  exitCode?: number;
};

type ManagedOperationOptions = {
  kind: ManagedOperationKind;
  label: string;
  progressTitle: string;
  terminalName: string;
  execution: vscode.ProcessExecution;
};

type ManagedOperation = {
  kind: ManagedOperationKind;
  label: string;
  execution: vscode.TaskExecution;
  cancellationRequested: boolean;
  finished: boolean;
  progressStatusBarItem: vscode.StatusBarItem;
  cancelStatusBarItem: vscode.StatusBarItem;
  completion: Promise<ManagedOperationResult>;
  resolveCompletion: (result: ManagedOperationResult) => void;
};

type LogMonitorState = {
  projectPath: string;
  candidateLogDirectories: string[];
  activeLogDirectory?: string;
  currentLogFilePath?: string;
  currentReadOffset: number;
  directoryWatcher?: fs.FSWatcher;
  pollTimer?: NodeJS.Timeout;
  hasReportedMissingLogDirectory: boolean;
  noLogFileReportedForDirectory?: string;
};

type DeviceInstallLogcatSession = {
  label: string;
  projectPath: string;
  packageName: string;
  adbPath: string;
  deviceSerial?: string;
  cancellationRequested: boolean;
  installProcess?: ChildProcessWithoutNullStreams;
  logcatProcess?: ChildProcessWithoutNullStreams;
};

type InsightsTraceSession = {
  label: string;
  projectPath: string;
  projectName: string;
  packageName: string;
  adbPath: string;
  deviceSerial: string;
  commandLinePath: string;
  cancellationRequested: boolean;
  installProcess?: ChildProcessWithoutNullStreams;
};

const MANAGED_TASK_TYPE = "picoUeHelperManaged";
const MANAGED_TASK_SOURCE = "PICO UE Helper";

let activeManagedOperation: ManagedOperation | undefined;
let activeLogMonitor: LogMonitorState | undefined;
let activeDeviceInstallLogcatSession:
  | DeviceInstallLogcatSession
  | undefined;
let activeInsightsTraceSession: InsightsTraceSession | undefined;

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("PICO UE Helper");
  context.subscriptions.push(output);

  const openEditorCommand = vscode.commands.registerCommand(
    "picoUeHelper.openUnrealEditor",
    async (uri?: vscode.Uri) => {
      await openUnrealEditor(uri, output);
    }
  );

  const generateOrRefreshProjectCommand = vscode.commands.registerCommand(
    "picoUeHelper.generateOrRefreshProject",
    async (uri?: vscode.Uri) => {
      await generateOrRefreshProject(uri, output);
    }
  );

  const queryManagedOperationCommand = vscode.commands.registerCommand(
    "picoUeHelper.queryManagedOperation",
    async () => {
      await queryManagedOperation(output);
    }
  );

  const setupAndroidSdkCommand = vscode.commands.registerCommand(
    "picoUeHelper.setupAndroidSdk",
    async (uri?: vscode.Uri) => {
      await setupAndroidSdk(uri, output);
    }
  );

  const buildWin64EditorCommand = vscode.commands.registerCommand(
    "picoUeHelper.buildWin64Editor",
    async (uri?: vscode.Uri) => {
      await buildWin64Editor(uri, output);
    }
  );

  const triggerLiveCodingCommand = vscode.commands.registerCommand(
    "picoUeHelper.triggerLiveCoding",
    async (uri?: vscode.Uri) => {
      await triggerLiveCoding(uri, output);
    }
  );

  const buildAndroidCommand = vscode.commands.registerCommand(
    "picoUeHelper.buildAndroid",
    async (uri?: vscode.Uri) => {
      await buildAndroid(uri, output);
    }
  );

  const packageAndroidApkCommand = vscode.commands.registerCommand(
    "picoUeHelper.packageAndroidApk",
    async (uri?: vscode.Uri) => {
      await packageAndroidApk(uri, output);
    }
  );

  const installApkAndStartLogcatCommand = vscode.commands.registerCommand(
    "picoUeHelper.installApkAndStartLogcat",
    async (uri?: vscode.Uri) => {
      await installApkAndStartLogcat(uri, output);
    }
  );

  const installApkAndStartInsightsTraceCommand = vscode.commands.registerCommand(
    "picoUeHelper.installApkAndStartInsightsTrace",
    async (uri?: vscode.Uri) => {
      await installApkAndStartInsightsTrace(uri, output);
    }
  );

  const packagePluginCommand = vscode.commands.registerCommand(
    "picoUeHelper.packagePlugin",
    async (uri?: vscode.Uri) => {
      await packagePlugin(uri, output);
    }
  );

  const startLogMonitorCommand = vscode.commands.registerCommand(
    "picoUeHelper.startLogMonitor",
    async (uri?: vscode.Uri) => {
      await startLogMonitor(uri, output);
    }
  );

  const stopLogMonitorCommand = vscode.commands.registerCommand(
    "picoUeHelper.stopLogMonitor",
    async () => {
      await stopLogMonitor(output);
    }
  );

  const cancelManagedOperationCommand = vscode.commands.registerCommand(
    "picoUeHelper.cancelManagedOperation",
    async (kind?: ManagedOperationKind) => {
      await cancelManagedOperation(kind, output);
    }
  );

  const registerUnrealMcpCommand = vscode.commands.registerCommand(
    "picoUeHelper.registerUnrealMcp",
    async () => {
      await registerUnrealMcp(output);
    }
  );

  const taskProcessEndDisposable = vscode.tasks.onDidEndTaskProcess((event) => {
    const operation = activeManagedOperation;
    if (!operation || operation.execution !== event.execution) {
      return;
    }

    const exitCode =
      typeof event.exitCode === "number" ? event.exitCode : undefined;
    const state: ManagedOperationState = operation.cancellationRequested
      ? "cancelled"
      : exitCode === undefined || exitCode === 0
        ? "completed"
        : "failed";

    finishManagedOperation(operation, state, exitCode, output);
  });

  const taskEndDisposable = vscode.tasks.onDidEndTask((event) => {
    const operation = activeManagedOperation;
    if (!operation || operation.execution !== event.execution) {
      return;
    }

    finishManagedOperation(
      operation,
      operation.cancellationRequested ? "cancelled" : "completed",
      undefined,
      output
    );
  });

  context.subscriptions.push(
    openEditorCommand,
    generateOrRefreshProjectCommand,
    queryManagedOperationCommand,
    setupAndroidSdkCommand,
    buildWin64EditorCommand,
    triggerLiveCodingCommand,
    buildAndroidCommand,
    packageAndroidApkCommand,
    installApkAndStartLogcatCommand,
    installApkAndStartInsightsTraceCommand,
    packagePluginCommand,
    startLogMonitorCommand,
    stopLogMonitorCommand,
    cancelManagedOperationCommand,
    registerUnrealMcpCommand,
    taskProcessEndDisposable,
    taskEndDisposable
  );

  void checkUprojectAndNotify(context, output);
}

async function checkUprojectAndNotify(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel
): Promise<void> {
  const uprojectFiles = await vscode.workspace.findFiles("**/*.uproject", "**/node_modules/**");
  
  if (uprojectFiles.length > 0) {
    output.appendLine(`[detect] Found ${uprojectFiles.length} .uproject file(s) in workspace`);
    
    const showWelcome = vscode.workspace.getConfiguration(CONFIG_SECTION).get("showWelcomeMessage", true);
    if (showWelcome) {
      const action = await showActionableInfoMessage(
        "Unreal Engine project detected. PICO UE Helper is enabled.",
        "View Features",
        "Do Not Show Again"
      );

      if (action === "View Features") {
        const readmePath = context.asAbsolutePath("README.md");
        if (!fs.existsSync(readmePath)) {
          output.appendLine(`[detect] README not found: ${readmePath}`);
          showPersistentErrorMessage("The bundled README document was not found.");
          return;
        }

        await vscode.commands.executeCommand(
          "markdown.showPreview",
          vscode.Uri.file(readmePath)
        );
      } else if (action === "Do Not Show Again") {
        await vscode.workspace.getConfiguration(CONFIG_SECTION).update("showWelcomeMessage", false, vscode.ConfigurationTarget.Global);
      }
    }
  }
}

export function deactivate() {
  stopActiveLogMonitor();

  if (activeDeviceInstallLogcatSession?.installProcess) {
    activeDeviceInstallLogcatSession.installProcess.kill();
  }

  if (activeDeviceInstallLogcatSession?.logcatProcess) {
    activeDeviceInstallLogcatSession.logcatProcess.kill();
  }

  activeDeviceInstallLogcatSession = undefined;
  activeInsightsTraceSession = undefined;

  if (!activeManagedOperation) {
    return;
  }

  activeManagedOperation.progressStatusBarItem.dispose();
  activeManagedOperation.cancelStatusBarItem.dispose();
  activeManagedOperation = undefined;
}

async function stopLogMonitor(output: vscode.OutputChannel): Promise<void> {
  const stoppedProjectPath = stopActiveLogMonitor(output);
  if (!stoppedProjectPath) {
    showAutoDismissInfoMessage("No log monitor is currently running.");
    return;
  }

  showAutoDismissSuccessMessage(`Stopped log monitoring for ${path.basename(stoppedProjectPath)}.`);
}

async function startLogMonitor(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  await startLogMonitorForProject(projectPath, output);
}

async function startLogMonitorForProject(
  projectPath: string,
  output: vscode.OutputChannel,
  options?: {
    showNotifications?: boolean;
    revealOutput?: boolean;
  }
): Promise<LogMonitorState | undefined> {
  const showNotifications = options?.showNotifications ?? true;
  const revealOutput = options?.revealOutput ?? true;
  const candidateLogDirectories = getProjectLogDirectories(projectPath);
  const invalidLogPath = candidateLogDirectories.find(
    (candidate) => fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()
  );
  if (invalidLogPath) {
    if (showNotifications) {
      showPersistentErrorMessage(`The log path is not a directory: ${invalidLogPath}`);
    }
    return;
  }

  if (
    activeLogMonitor &&
    path.normalize(activeLogMonitor.projectPath).toLowerCase() ===
      path.normalize(projectPath).toLowerCase()
  ) {
    output.appendLine(`[log-monitor] Already monitoring project logs: ${projectPath}`);
    if (revealOutput) {
      output.show(true);
    }
    if (showNotifications) {
      showAutoDismissInfoMessage("Log monitoring is already running for this project.");
    }
    return activeLogMonitor;
  }

  stopActiveLogMonitor(output);

  const monitor: LogMonitorState = {
    projectPath,
    candidateLogDirectories,
    currentReadOffset: 0,
    hasReportedMissingLogDirectory: false
  };
  activeLogMonitor = monitor;

  output.appendLine(`[log-monitor] Start monitoring project logs: ${projectPath}`);
  output.appendLine(
    `[log-monitor] Candidate log directories: ${candidateLogDirectories.join(", ")}`
  );

  refreshActiveLogDirectory(monitor, output);
  attachLatestLogFile(monitor, output, true);

  monitor.pollTimer = setInterval(() => {
    handleLogMonitorTick(monitor, output);
  }, LOG_MONITOR_POLL_INTERVAL_MS);

  if (showNotifications) {
    showAutoDismissSuccessMessage(
      "UE log monitoring started. If no log file exists yet, output will begin after Unreal Editor writes one."
    );
  }
  if (revealOutput) {
    output.show(true);
  }
  return monitor;
}

function stopActiveLogMonitor(output?: vscode.OutputChannel): string | undefined {
  if (!activeLogMonitor) {
    return undefined;
  }

  const stoppedProjectPath = activeLogMonitor.projectPath;
  activeLogMonitor.directoryWatcher?.close();
  if (activeLogMonitor.pollTimer) {
    clearInterval(activeLogMonitor.pollTimer);
  }

  output?.appendLine(
    `[log-monitor] Stopped monitoring project logs: ${stoppedProjectPath}`
  );
  activeLogMonitor = undefined;
  return stoppedProjectPath;
}

function handleLogMonitorTick(
  monitor: LogMonitorState,
  output: vscode.OutputChannel
): void {
  if (activeLogMonitor !== monitor) {
    return;
  }

  try {
    refreshActiveLogDirectory(monitor, output);
    attachLatestLogFile(monitor, output, false);
    flushLogFileDelta(monitor, output);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[log-monitor] Monitor tick failed: ${message}`);
  }
}

function attachLatestLogFile(
  monitor: LogMonitorState,
  output: vscode.OutputChannel,
  readTailOnSwitch: boolean
): void {
  if (!monitor.activeLogDirectory) {
    return;
  }

  const latestLogFile = findLatestLogFile(monitor.activeLogDirectory);
  if (!latestLogFile) {
    if (monitor.noLogFileReportedForDirectory !== monitor.activeLogDirectory) {
      output.appendLine(
        `[log-monitor] No .log file found in ${monitor.activeLogDirectory} yet.`
      );
      monitor.noLogFileReportedForDirectory = monitor.activeLogDirectory;
    }
    return;
  }

  monitor.noLogFileReportedForDirectory = undefined;

  const normalizedLatest = path.normalize(latestLogFile);
  const normalizedCurrent = monitor.currentLogFilePath
    ? path.normalize(monitor.currentLogFilePath)
    : undefined;
  if (
    normalizedCurrent &&
    normalizedCurrent.toLowerCase() === normalizedLatest.toLowerCase()
  ) {
    return;
  }

  monitor.currentLogFilePath = latestLogFile;
  monitor.currentReadOffset = 0;
  output.appendLine(`[log-monitor] Attached to log file: ${latestLogFile}`);

  if (readTailOnSwitch) {
    flushLogTail(monitor, output);
    return;
  }

  try {
    monitor.currentReadOffset = fs.statSync(latestLogFile).size;
  } catch {
    monitor.currentReadOffset = 0;
  }
}

function findLatestLogFile(logDirectory: string): string | undefined {
  const candidates = fs
    .readdirSync(logDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".log")
    .map((entry) => {
      const filePath = path.join(logDirectory, entry.name);
      const mtimeMs = fs.statSync(filePath).mtimeMs;
      return { filePath, mtimeMs };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);

  return candidates[0]?.filePath;
}

function getProjectLogDirectories(projectPath: string): string[] {
  const candidates: string[] = [];
  const homeDir = process.env.HOME?.trim();
  const projectName = path.basename(projectPath, ".uproject");

  if (IS_MACOS && homeDir) {
    candidates.push(
      path.join(homeDir, "Library", "Logs", "Unreal Engine", `${projectName}Editor`)
    );
  }

  candidates.push(getProjectSavedLogDirectory(projectPath));
  return Array.from(new Set(candidates.map((candidate) => path.normalize(candidate))));
}

function getProjectSavedLogDirectory(projectPath: string): string {
  return path.join(path.dirname(projectPath), "Saved", "Logs");
}

function refreshActiveLogDirectory(
  monitor: LogMonitorState,
  output: vscode.OutputChannel
): void {
  const resolvedLogDirectory = findFirstExistingLogDirectory(
    monitor.candidateLogDirectories
  );
  const normalizedResolved = resolvedLogDirectory
    ? path.normalize(resolvedLogDirectory).toLowerCase()
    : undefined;
  const normalizedCurrent = monitor.activeLogDirectory
    ? path.normalize(monitor.activeLogDirectory).toLowerCase()
    : undefined;

  if (normalizedCurrent === normalizedResolved) {
    return;
  }

  monitor.directoryWatcher?.close();
  monitor.directoryWatcher = undefined;
  monitor.activeLogDirectory = resolvedLogDirectory;
  monitor.currentLogFilePath = undefined;
  monitor.currentReadOffset = 0;
  monitor.noLogFileReportedForDirectory = undefined;

  if (!resolvedLogDirectory) {
    if (!monitor.hasReportedMissingLogDirectory) {
      output.appendLine(
        `[log-monitor] Waiting for log directory. Candidates: ${monitor.candidateLogDirectories.join(", ")}`
      );
      monitor.hasReportedMissingLogDirectory = true;
    }
    return;
  }

  monitor.hasReportedMissingLogDirectory = false;
  output.appendLine(`[log-monitor] Using log directory: ${resolvedLogDirectory}`);

  try {
    monitor.directoryWatcher = fs.watch(
      resolvedLogDirectory,
      { persistent: false },
      () => {
        handleLogMonitorTick(monitor, output);
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[log-monitor] Failed to watch directory ${resolvedLogDirectory}: ${message}`);
  }
}

function findFirstExistingLogDirectory(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }

  return undefined;
}

function flushLogTail(
  monitor: LogMonitorState,
  output: vscode.OutputChannel
): void {
  if (!monitor.currentLogFilePath || !fs.existsSync(monitor.currentLogFilePath)) {
    return;
  }

  const stat = fs.statSync(monitor.currentLogFilePath);
  const startOffset = Math.max(0, stat.size - LOG_MONITOR_TAIL_BYTES);
  const tail = readUtf8FileRange(
    monitor.currentLogFilePath,
    startOffset,
    stat.size
  );
  monitor.currentReadOffset = stat.size;

  if (!tail.trim()) {
    return;
  }

  output.appendLine("[log-monitor] Showing recent log tail:");
  output.append(normalizeLogChunkForOutput(tail));
}

function flushLogFileDelta(
  monitor: LogMonitorState,
  output: vscode.OutputChannel
): void {
  if (!monitor.currentLogFilePath || !fs.existsSync(monitor.currentLogFilePath)) {
    return;
  }

  const stat = fs.statSync(monitor.currentLogFilePath);
  if (stat.size < monitor.currentReadOffset) {
    output.appendLine("[log-monitor] Log file was truncated, resetting read position.");
    monitor.currentReadOffset = 0;
  }

  if (stat.size === monitor.currentReadOffset) {
    return;
  }

  const delta = readUtf8FileRange(
    monitor.currentLogFilePath,
    monitor.currentReadOffset,
    stat.size
  );
  monitor.currentReadOffset = stat.size;

  if (!delta) {
    return;
  }

  output.append(normalizeLogChunkForOutput(delta));
}

function normalizeLogChunkForOutput(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

function readUtf8FileRange(
  filePath: string,
  startOffset: number,
  endOffset: number
): string {
  const safeStart = Math.max(0, Math.floor(startOffset));
  const safeEnd = Math.max(safeStart, Math.floor(endOffset));
  const byteLength = safeEnd - safeStart;
  if (byteLength === 0) {
    return "";
  }

  const fileDescriptor = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(byteLength);
    const bytesRead = fs.readSync(fileDescriptor, buffer, 0, byteLength, safeStart);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fileDescriptor);
  }
}

async function openUnrealEditor(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  const editorPath = resolveUnrealEditorPath(projectPath, output);
  const editorLaunchPath = resolveEditorLaunchPath(editorPath, output);
  if (IS_WINDOWS) {
    const openedByShell = await tryOpenProjectViaShell(projectPath, output);
    if (openedByShell) {
      showAutoDismissInfoMessage("Project open request sent.");
      return;
    }

    output.appendLine("[open] Windows launch prefers UnrealVersionSelector for .uproject parity.");
    const launchedByUvs = tryLaunchViaUnrealVersionSelector(projectPath, output);
    if (launchedByUvs) {
      showAutoDismissInfoMessage("Project open request sent.");
      return;
    }

    output.appendLine(
      "[open] UnrealVersionSelector launch unavailable, falling back to direct Unreal Editor startup."
    );
  }

  if (IS_MACOS) {
    const openedByShell = tryOpenProjectViaMacOpen(projectPath, output);
    if (openedByShell) {
      showAutoDismissInfoMessage("Project open request sent.");
      return;
    }

    output.appendLine(
      "[open] macOS shell open unavailable, falling back to direct Unreal Editor startup."
    );
  }

  if (!editorLaunchPath || !fs.existsSync(editorLaunchPath)) {
    await promptToOpenSettings(
      getMissingEditorMessage()
    );
    return;
  }

  output.appendLine(`[open] Editor: ${editorPath}`);
  if (editorLaunchPath !== editorPath) {
    output.appendLine(`[open] Launch executable: ${editorLaunchPath}`);
  }
  output.appendLine(`[open] Project: ${projectPath}`);

  try {
    const child = spawn(editorLaunchPath, [projectPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: !IS_MACOS
    });

    child.unref();
    showAutoDismissInfoMessage("Project open request sent.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[error] Failed to launch editor: ${message}`);
    showPersistentErrorMessage(`Failed to launch Unreal Editor: ${message}`);
  }
}

async function generateOrRefreshProject(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  const buildScriptPath = resolveBuildBatchPath(projectPath, output);
  if (!buildScriptPath || !fs.existsSync(buildScriptPath)) {
    const generatedByUvs = tryGenerateProjectFilesViaUnrealVersionSelector(
      projectPath,
      output
    );
    if (generatedByUvs) {
      showAutoDismissInfoMessage(
        "Build.bat was not found. UnrealVersionSelector was used to generate or refresh project files."
      );
      return;
    }

    await promptToOpenSettings(
      getMissingBuildScriptMessage()
    );
    return;
  }

  const engineRoot = resolveEngineRoot(projectPath, output);
  output.appendLine(`[project] ${getBuildScriptLabel()}: ${buildScriptPath}`);
  output.appendLine(`[project] Project: ${projectPath}`);
  const args = [
    "-projectfiles",
    `-project=${projectPath}`,
    "-game",
    "-rocket",
    "-progress",
    "-VSCode"
  ];
  const command = buildScriptCommand(buildScriptPath, args);
  output.appendLine(`[project] Command: ${command}`);

  const result = await runManagedOperation(
    {
      kind: "generate-project",
      label: "Workspace Generation",
      progressTitle: "Generating or refreshing workspace",
      terminalName: "UE Generate Or Refresh Project",
      execution: createBuildScriptProcessExecution(
        buildScriptPath,
        args,
        engineRoot ?? path.dirname(projectPath)
      )
    },
    output
  );

  if (!result) {
    return;
  }

  showManagedOperationResult(
    result,
    "Workspace generation or refresh completed.",
    "Workspace generation or refresh was cancelled.",
    "Workspace generation or refresh failed"
  );
}

async function resolveUprojectPath(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<string | undefined> {
  const candidate = uri ?? vscode.window.activeTextEditor?.document.uri;

  if (!candidate) {
    showPersistentWarningMessage("No target resource or active file is available.");
    return undefined;
  }

  if (candidate.scheme !== "file") {
    showPersistentWarningMessage("Only local files are supported.");
    return undefined;
  }

  const filePath = candidate.fsPath;

  if (!fs.existsSync(filePath)) {
    showPersistentWarningMessage(`Resource does not exist: ${filePath}`);
    return undefined;
  }

  if (path.extname(filePath).toLowerCase() === ".uproject") {
    return filePath;
  }

  const resolvedProjectPath = await findBestMatchingUproject(filePath, output);
  if (!resolvedProjectPath) {
    showPersistentWarningMessage(
      "Could not resolve a matching .uproject file from the selected resource."
    );
    return undefined;
  }

  output.appendLine(`[project] Resolved ${filePath} -> ${resolvedProjectPath}`);
  return resolvedProjectPath;
}

async function resolveUpluginPath(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<string | undefined> {
  const candidate = uri ?? vscode.window.activeTextEditor?.document.uri;

  if (!candidate) {
    showPersistentWarningMessage("No target resource or active file is available.");
    return undefined;
  }

  if (candidate.scheme !== "file") {
    showPersistentWarningMessage("Only local files are supported.");
    return undefined;
  }

  const filePath = candidate.fsPath;
  if (!fs.existsSync(filePath)) {
    showPersistentWarningMessage(`Resource does not exist: ${filePath}`);
    return undefined;
  }

  if (path.extname(filePath).toLowerCase() !== ".uplugin") {
    showPersistentWarningMessage("Use this command on a .uplugin file.");
    return undefined;
  }

  return filePath;
}

function shellQuote(value: string): string {
  if (IS_WINDOWS) {
    return `'${value.replace(/'/g, "''")}'`;
  }

  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function buildScriptCommand(scriptPath: string, args: string[]): string {
  const quotedArgs = args.map((arg) => shellQuote(arg)).join(" ");

  if (IS_WINDOWS) {
    return `& ${shellQuote(scriptPath)}${quotedArgs ? ` ${quotedArgs}` : ""}`;
  }

  if (scriptPath.toLowerCase().endsWith(".command")) {
    return `bash ${shellQuote(scriptPath)}${quotedArgs ? ` ${quotedArgs}` : ""}`;
  }

  return `${shellQuote(scriptPath)}${quotedArgs ? ` ${quotedArgs}` : ""}`;
}

function getBuildScriptRelativePath(): string {
  return IS_WINDOWS
    ? WINDOWS_BUILD_SCRIPT_RELATIVE_PATH
    : MAC_BUILD_SCRIPT_RELATIVE_PATH;
}

function getRunUATRelativePath(): string {
  return IS_WINDOWS
    ? WINDOWS_RUN_UAT_RELATIVE_PATH
    : MAC_RUN_UAT_RELATIVE_PATH;
}

function getEditorRelativePath(): string {
  return IS_WINDOWS
    ? WINDOWS_UNREAL_EDITOR_RELATIVE_PATH
    : MAC_UNREAL_EDITOR_RELATIVE_PATH;
}

function getEditorCmdRelativePath(): string {
  return IS_WINDOWS
    ? WINDOWS_UNREAL_EDITOR_CMD_RELATIVE_PATH
    : MAC_UNREAL_EDITOR_CMD_RELATIVE_PATH;
}

function getSetupAndroidRelativePath(): string {
  return IS_WINDOWS
    ? WINDOWS_SETUP_ANDROID_RELATIVE_PATH
    : MAC_SETUP_ANDROID_RELATIVE_PATH;
}

function getEditorLabel(): string {
  return IS_WINDOWS ? "UnrealEditor.exe" : "UnrealEditor.app";
}

function getEditorCmdLabel(): string {
  return IS_WINDOWS ? "UnrealEditor-Cmd.exe" : "UnrealEditor-Cmd";
}

function getBuildScriptLabel(): string {
  return IS_WINDOWS ? "Build.bat" : "Build.sh";
}

function getRunUATLabel(): string {
  return IS_WINDOWS ? "RunUAT.bat" : "RunUAT.sh";
}

function getSetupAndroidLabel(): string {
  return IS_WINDOWS ? "SetupAndroid.bat" : "SetupAndroid.command";
}

function getUnrealTraceServerLabel(): string {
  return IS_WINDOWS ? "UnrealTraceServer.exe" : "UnrealTraceServer";
}

function getUnrealInsightsLabel(): string {
  return IS_WINDOWS ? "UnrealInsights.exe" : "UnrealInsights";
}

function getMissingEditorMessage(): string {
  if (IS_WINDOWS) {
    return `${getEditorLabel()} was not found, and the UnrealVersionSelector fallback failed. Make sure a usable .code-workspace exists next to the project, or configure picoUeHelper.unrealEditorPath / picoUeHelper.unrealVersionSelectorPath in settings.`;
  }

  return `${getEditorLabel()} was not found. Make sure a usable .code-workspace exists next to the project, or configure picoUeHelper.unrealEditorPath in settings.`;
}

function getMissingBuildScriptMessage(): string {
  if (IS_WINDOWS) {
    return `${getBuildScriptLabel()} was not found, and the UnrealVersionSelector fallback failed. Make sure a usable .code-workspace exists next to the project, or configure picoUeHelper.buildBatchPath / picoUeHelper.unrealVersionSelectorPath in settings.`;
  }

  return `${getBuildScriptLabel()} was not found. Make sure a usable .code-workspace exists next to the project, or configure picoUeHelper.buildBatchPath in settings.`;
}

function resolveUnrealEditorPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const configuredEditorPath = String(config.get("unrealEditorPath", "")).trim();
  if (configuredEditorPath) {
    output.appendLine(`[engine] Using configured ${getEditorLabel()}: ${configuredEditorPath}`);
    return configuredEditorPath;
  }

  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  return path.join(engineRoot, getEditorRelativePath());
}

function resolveEditorLaunchPath(
  editorPath: string | undefined,
  output: vscode.OutputChannel
): string | undefined {
  if (!editorPath) {
    return undefined;
  }

  if (!IS_MACOS) {
    return editorPath;
  }

  if (!editorPath.toLowerCase().endsWith(".app")) {
    return editorPath;
  }

  const appName = path.basename(editorPath, ".app");
  const executableCandidates = [
    path.join(editorPath, "Contents", "MacOS", appName),
    path.join(editorPath, "Contents", "MacOS", "UnrealEditor")
  ];

  for (const candidate of executableCandidates) {
    if (fs.existsSync(candidate)) {
      output.appendLine(`[open] Resolved macOS app bundle to executable: ${candidate}`);
      return candidate;
    }
  }

  output.appendLine(
    `[open] Failed to locate executable inside app bundle: ${editorPath}`
  );
  return undefined;
}

function resolveUnrealEditorCmdPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const configuredEditorPath = String(config.get("unrealEditorPath", "")).trim();
  if (configuredEditorPath) {
    const inferredEditorCmdPath = inferEditorCmdPathFromEditorPath(configuredEditorPath);
    output.appendLine(
      `[engine] Using inferred ${getEditorCmdLabel()} from configured ${getEditorLabel()}: ${inferredEditorCmdPath}`
    );
    return inferredEditorCmdPath;
  }

  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  return path.join(engineRoot, getEditorCmdRelativePath());
}

function resolveUnrealTraceServerPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  if (IS_WINDOWS) {
    return path.join(engineRoot, WINDOWS_UNREAL_TRACE_SERVER_RELATIVE_PATH);
  }

  const candidates = MAC_UNREAL_TRACE_SERVER_RELATIVE_PATHS.map((relativePath) =>
    path.join(engineRoot, relativePath)
  );
  const resolved = candidates.find((candidate) => fs.existsSync(candidate));
  if (!resolved) {
    output.appendLine(
      `[trace] ${getUnrealTraceServerLabel()} candidates not found: ${candidates.join(", ")}`
    );
  }
  return resolved ?? candidates[0];
}

function resolveUnrealInsightsPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  if (IS_WINDOWS) {
    return path.join(engineRoot, WINDOWS_UNREAL_INSIGHTS_RELATIVE_PATH);
  }

  const candidates = MAC_UNREAL_INSIGHTS_RELATIVE_PATHS.map((relativePath) =>
    path.join(engineRoot, relativePath)
  );
  const resolved = candidates.find((candidate) => fs.existsSync(candidate));
  if (!resolved) {
    output.appendLine(
      `[trace] ${getUnrealInsightsLabel()} candidates not found: ${candidates.join(", ")}`
    );
  }
  return resolved ?? candidates[0];
}

function inferEditorCmdPathFromEditorPath(editorPath: string): string {
  if (IS_WINDOWS) {
    return path.join(path.dirname(editorPath), "UnrealEditor-Cmd.exe");
  }

  if (editorPath.toLowerCase().endsWith(".app")) {
    return path.join(
      path.dirname(editorPath),
      "UnrealEditor-Cmd"
    );
  }

  return path.join(path.dirname(editorPath), "UnrealEditor-Cmd");
}

function resolveBuildBatchPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const configuredBuildBatPath = String(config.get("buildBatchPath", "")).trim();
  if (configuredBuildBatPath) {
    output.appendLine(`[engine] Using configured ${getBuildScriptLabel()}: ${configuredBuildBatPath}`);
    return configuredBuildBatPath;
  }

  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  return path.join(engineRoot, getBuildScriptRelativePath());
}

function resolveRunUATPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const configuredBuildBatPath = String(config.get("buildBatchPath", "")).trim();
  if (configuredBuildBatPath) {
    const runUATPath = path.join(
      path.dirname(configuredBuildBatPath),
      path.basename(getRunUATRelativePath())
    );
    output.appendLine(`[engine] Using inferred ${getRunUATLabel()} from configured build script: ${runUATPath}`);
    return runUATPath;
  }

  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  return path.join(engineRoot, getRunUATRelativePath());
}

function tryLaunchViaUnrealVersionSelector(
  projectPath: string,
  output: vscode.OutputChannel
): boolean {
  if (!IS_WINDOWS) {
    return false;
  }

  const uvsPath = resolveUnrealVersionSelectorPath(output);
  if (!uvsPath || !fs.existsSync(uvsPath)) {
    output.appendLine("[uvs] UnrealVersionSelector.exe not found for open fallback.");
    return false;
  }

  output.appendLine(`[uvs] Fallback open via UnrealVersionSelector: ${uvsPath}`);

  try {
    const child = spawn(uvsPath, ["/editor", projectPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: false
    });
    child.unref();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[uvs] Failed to open project via UnrealVersionSelector: ${message}`);
    return false;
  }
}

function tryGenerateProjectFilesViaUnrealVersionSelector(
  projectPath: string,
  output: vscode.OutputChannel
): boolean {
  if (!IS_WINDOWS) {
    return false;
  }

  const uvsPath = resolveUnrealVersionSelectorPath(output);
  if (!uvsPath || !fs.existsSync(uvsPath)) {
    output.appendLine("[uvs] UnrealVersionSelector.exe not found for generate fallback.");
    return false;
  }

  output.appendLine(`[uvs] Fallback generate via UnrealVersionSelector: ${uvsPath}`);

  try {
    const child = spawn(uvsPath, ["/projectfiles", projectPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: false
    });
    child.unref();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[uvs] Failed to generate via UnrealVersionSelector: ${message}`);
    return false;
  }
}

function resolveUnrealVersionSelectorPath(
  output: vscode.OutputChannel
): string | undefined {
  if (!IS_WINDOWS) {
    return undefined;
  }

  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const configuredPath = String(
    config.get("unrealVersionSelectorPath", "")
  ).trim();
  if (configuredPath) {
    output.appendLine(
      `[uvs] Using configured UnrealVersionSelector.exe: ${configuredPath}`
    );
    return configuredPath;
  }

  const commandCandidates = [
    {
      keyPath: "HKEY_CLASSES_ROOT\\Unreal.ProjectFile\\shell\\open\\command",
      label: "HKCR open command"
    },
    {
      keyPath:
        "HKEY_CURRENT_USER\\Software\\Classes\\Unreal.ProjectFile\\shell\\open\\command",
      label: "HKCU open command"
    },
    {
      keyPath:
        "HKEY_LOCAL_MACHINE\\SOFTWARE\\Classes\\Unreal.ProjectFile\\shell\\open\\command",
      label: "HKLM open command"
    }
  ];

  for (const candidate of commandCandidates) {
    const commandValue = queryRegistryDefaultValue(
      candidate.keyPath,
      output,
      candidate.label
    );
    if (!commandValue) {
      continue;
    }

    const exePath = extractExecutablePathFromCommand(commandValue);
    if (!exePath) {
      continue;
    }

    const normalizedPath = path.normalize(exePath);
    if (
      normalizedPath.toLowerCase().endsWith("unrealversionselector.exe") &&
      fs.existsSync(normalizedPath)
    ) {
      output.appendLine(
        `[uvs] UnrealVersionSelector.exe detected from registry: ${normalizedPath}`
      );
      return normalizedPath;
    }
  }

  const pathCandidates = [
    path.join(
      process.env["ProgramFiles(x86)"] ?? "",
      "Epic Games",
      "Launcher",
      "Engine",
      "Binaries",
      "Win64",
      "UnrealVersionSelector.exe"
    ),
    path.join(
      process.env.ProgramFiles ?? "",
      "Epic Games",
      "Launcher",
      "Engine",
      "Binaries",
      "Win64",
      "UnrealVersionSelector.exe"
    )
  ].filter((candidate) => candidate.length > 0);

  for (const candidate of pathCandidates) {
    if (fs.existsSync(candidate)) {
      output.appendLine(`[uvs] UnrealVersionSelector.exe detected by default path: ${candidate}`);
      return candidate;
    }
  }

  return undefined;
}

function resolveEngineRoot(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const engineAssociationRoot = resolveEngineRootFromUprojectAssociation(
    projectPath,
    output
  );
  if (engineAssociationRoot) {
    return engineAssociationRoot;
  }

  const workspaceEngineRoot = resolveEngineRootFromCodeWorkspace(projectPath, output);
  if (workspaceEngineRoot) {
    return workspaceEngineRoot;
  }

  output.appendLine("[engine] Failed to resolve engine root from both EngineAssociation and .code-workspace.");
  return undefined;
}

function resolveEngineRootFromCodeWorkspace(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const workspacePath = findPreferredCodeWorkspacePath(projectPath);
  if (!workspacePath) {
    output.appendLine("[engine] No .code-workspace file found next to the .uproject file.");
    return undefined;
  }

  output.appendLine(`[engine] Reading workspace file: ${workspacePath}`);

  const workspaceFile = parseCodeWorkspaceFile(workspacePath, output);
  if (!workspaceFile?.folders?.length) {
    output.appendLine("[engine] Workspace file does not contain any folders.");
    return undefined;
  }

  for (const folder of workspaceFile.folders) {
    if (!folder.path) {
      continue;
    }

    const candidateRoot = resolveWorkspaceFolderCandidatePath(
      workspacePath,
      folder.path,
      output
    );
    if (!candidateRoot) {
      continue;
    }
    const candidateBuildScript = path.join(candidateRoot, getBuildScriptRelativePath());

    output.appendLine(
      `[engine] Checking workspace folder for UE root: ${candidateRoot}`
    );

    if (fs.existsSync(candidateBuildScript)) {
      output.appendLine(`[engine] Engine root detected from .code-workspace: ${candidateRoot}`);
      return candidateRoot;
    }
  }

  output.appendLine("[engine] No workspace folder matched a valid Unreal Engine root.");
  return undefined;
}

function resolveWorkspaceFolderCandidatePath(
  workspacePath: string,
  folderPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const normalizedFolderPath = folderPath.trim();
  if (!normalizedFolderPath) {
    return undefined;
  }

  if (!IS_WINDOWS && isWindowsAbsolutePath(normalizedFolderPath)) {
    output.appendLine(
      `[engine] Ignoring Windows-only workspace folder on ${process.platform}: ${normalizedFolderPath}`
    );
    return undefined;
  }

  if (path.isAbsolute(normalizedFolderPath)) {
    return path.normalize(normalizedFolderPath);
  }

  return path.normalize(path.resolve(path.dirname(workspacePath), normalizedFolderPath));
}

function findPreferredCodeWorkspacePath(projectPath: string): string | undefined {
  const projectDir = path.dirname(projectPath);
  const preferredWorkspacePath = path.join(
    projectDir,
    `${path.basename(projectPath, path.extname(projectPath))}.code-workspace`
  );

  if (fs.existsSync(preferredWorkspacePath)) {
    return preferredWorkspacePath;
  }

  const workspaceFiles = fs
    .readdirSync(projectDir)
    .filter((entry: string) => entry.toLowerCase().endsWith(".code-workspace"))
    .sort((left: string, right: string) =>
      left.localeCompare(right, undefined, { sensitivity: "base" })
    );

  if (workspaceFiles.length === 0) {
    return undefined;
  }

  return path.join(projectDir, workspaceFiles[0]);
}

function parseCodeWorkspaceFile(
  workspacePath: string,
  output: vscode.OutputChannel
): CodeWorkspaceFile | undefined {
  try {
    const content = fs.readFileSync(workspacePath, "utf8");
    return JSON.parse(content) as CodeWorkspaceFile;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[engine] Failed to parse .code-workspace: ${message}`);
    return undefined;
  }
}

function resolveEngineRootFromUprojectAssociation(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const uproject = parseUprojectFile(projectPath, output);
  const engineAssociation = uproject?.EngineAssociation?.trim();

  if (!engineAssociation) {
    output.appendLine("[engine] .uproject does not contain EngineAssociation.");
    return undefined;
  }

  output.appendLine(`[engine] Resolving EngineAssociation: ${engineAssociation}`);

  const directAssociationRoot = resolveEngineRootFromDirectAssociationPath(
    engineAssociation,
    output
  );
  if (directAssociationRoot) {
    return directAssociationRoot;
  }

  if (IS_MACOS) {
    const macAssociationRoot = resolveMacEngineRootFromAssociation(
      engineAssociation,
      output
    );
    if (macAssociationRoot) {
      return macAssociationRoot;
    }
  }

  if (!IS_WINDOWS) {
    output.appendLine(
      `[engine] EngineAssociation fallback is not implemented for ${process.platform}.`
    );
    return undefined;
  }

  const registryCandidates = [
    {
      keyPath: "HKEY_CURRENT_USER\\Software\\Epic Games\\Unreal Engine\\Builds",
      valueName: engineAssociation,
      valueField: engineAssociation,
      label: "HKCU Builds"
    },
    {
      keyPath: `HKEY_LOCAL_MACHINE\\SOFTWARE\\EpicGames\\Unreal Engine\\${engineAssociation}`,
      valueName: "InstalledDirectory",
      valueField: "InstalledDirectory",
      label: "HKLM EpicGames"
    },
    {
      keyPath: `HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\EpicGames\\Unreal Engine\\${engineAssociation}`,
      valueName: "InstalledDirectory",
      valueField: "InstalledDirectory",
      label: "HKLM WOW6432Node"
    }
  ];

  for (const candidate of registryCandidates) {
    const registryValue = queryRegistryValue(
      candidate.keyPath,
      candidate.valueName,
      output,
      candidate.label
    );

    if (!registryValue) {
      continue;
    }

    const engineRoot = normalizeEngineRootCandidate(registryValue);
    const buildScriptPath = path.join(engineRoot, getBuildScriptRelativePath());

    output.appendLine(
      `[engine] Registry candidate ${candidate.label} => ${engineRoot}`
    );

    if (fs.existsSync(buildScriptPath)) {
      output.appendLine(
        `[engine] Engine root detected from EngineAssociation: ${engineRoot}`
      );
      return engineRoot;
    }

    output.appendLine(
      `[engine] Registry candidate does not contain ${getBuildScriptLabel()}: ${buildScriptPath}`
    );
  }

  output.appendLine(
    `[engine] No registry entry matched EngineAssociation: ${engineAssociation}`
  );
  return undefined;
}

function resolveEngineRootFromDirectAssociationPath(
  engineAssociation: string,
  output: vscode.OutputChannel
): string | undefined {
  if (!path.isAbsolute(engineAssociation)) {
    return undefined;
  }

  const engineRoot = normalizeEngineRootCandidate(engineAssociation);
  const buildScriptPath = path.join(engineRoot, getBuildScriptRelativePath());
  output.appendLine(`[engine] Checking EngineAssociation as direct path: ${engineRoot}`);

  if (fs.existsSync(buildScriptPath)) {
    output.appendLine(
      `[engine] Engine root detected from direct EngineAssociation path: ${engineRoot}`
    );
    return engineRoot;
  }

  return undefined;
}

function resolveMacEngineRootFromAssociation(
  engineAssociation: string,
  output: vscode.OutputChannel
): string | undefined {
  const homeDir = process.env.HOME?.trim();
  const baseDirectories = [
    path.join("/Users", "Shared", "Epic Games"),
    path.join("/Users", "Shared", "EpicGames"),
    path.join("/Applications", "Epic Games"),
    path.join("/Applications", "EpicGames"),
    homeDir ? path.join(homeDir, "Epic Games") : "",
    homeDir ? path.join(homeDir, "Applications", "Epic Games") : ""
  ].filter((candidate) => candidate.length > 0);
  const candidateNames = buildEngineAssociationCandidateNames(engineAssociation);

  for (const baseDirectory of baseDirectories) {
    if (!fs.existsSync(baseDirectory)) {
      continue;
    }

    for (const candidateName of candidateNames) {
      const matchedDirectory = findChildDirectoryCaseInsensitive(
        baseDirectory,
        candidateName
      );
      if (!matchedDirectory) {
        continue;
      }

      const engineRoot = normalizeEngineRootCandidate(matchedDirectory);
      const buildScriptPath = path.join(engineRoot, getBuildScriptRelativePath());
      output.appendLine(
        `[engine] Checking macOS EngineAssociation candidate: ${engineRoot}`
      );

      if (fs.existsSync(buildScriptPath)) {
        output.appendLine(
          `[engine] Engine root detected from macOS EngineAssociation: ${engineRoot}`
        );
        return engineRoot;
      }
    }
  }

  output.appendLine(
    `[engine] No macOS install matched EngineAssociation: ${engineAssociation}`
  );
  return undefined;
}

function buildEngineAssociationCandidateNames(engineAssociation: string): string[] {
  const normalizedAssociation = engineAssociation.trim().replace(/[\\/]+$/, "");
  const names = new Set<string>();

  if (!normalizedAssociation) {
    return [];
  }

  names.add(normalizedAssociation);

  const associationWithoutPrefix = normalizedAssociation.replace(/^UE[_-]?/i, "");
  if (associationWithoutPrefix) {
    names.add(associationWithoutPrefix);
    names.add(`UE_${associationWithoutPrefix}`);
  }

  if (/^\d+(?:\.\d+)+$/.test(normalizedAssociation)) {
    names.add(`UE_${normalizedAssociation}`);
  }

  return Array.from(names);
}

function findChildDirectoryCaseInsensitive(
  parentDirectory: string,
  directoryName: string
): string | undefined {
  try {
    const entries = fs.readdirSync(parentDirectory, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        entry.name.localeCompare(directoryName, undefined, { sensitivity: "base" }) === 0
      ) {
        return path.join(parentDirectory, entry.name);
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function parseUprojectFile(
  projectPath: string,
  output: vscode.OutputChannel
): UprojectFile | undefined {
  try {
    const content = fs.readFileSync(projectPath, "utf8");
    return JSON.parse(content) as UprojectFile;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[engine] Failed to parse .uproject: ${message}`);
    return undefined;
  }
}

function parseUpluginFile(
  pluginPath: string,
  output: vscode.OutputChannel
): UpluginFile | undefined {
  try {
    const content = fs.readFileSync(pluginPath, "utf8");
    return JSON.parse(content) as UpluginFile;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[plugin] Failed to parse .uplugin: ${message}`);
    return undefined;
  }
}

function queryRegistryValue(
  keyPath: string,
  valueName: string,
  output: vscode.OutputChannel,
  label: string
): string | undefined {
  if (!IS_WINDOWS) {
    return undefined;
  }

  try {
    const result = execFileSync(getRegExecutablePath(), ["query", keyPath, "/v", valueName], {
      encoding: "utf8",
      windowsHide: true
    });

    const parsedValue = parseRegistryQueryOutput(result, valueName);
    if (parsedValue) {
      output.appendLine(`[engine] Registry hit (${label}): ${keyPath} -> ${parsedValue}`);
    }

    return parsedValue;
  } catch {
    output.appendLine(`[engine] Registry miss (${label}): ${keyPath} /v ${valueName}`);
    return undefined;
  }
}

function queryRegistryDefaultValue(
  keyPath: string,
  output: vscode.OutputChannel,
  label: string
): string | undefined {
  if (!IS_WINDOWS) {
    return undefined;
  }

  try {
    const result = execFileSync(getRegExecutablePath(), ["query", keyPath, "/ve"], {
      encoding: "utf8",
      windowsHide: true
    });

    const parsedValue = parseRegistryQueryOutput(result, "(Default)");
    if (parsedValue) {
      output.appendLine(`[uvs] Registry hit (${label}): ${keyPath} -> ${parsedValue}`);
    }

    return parsedValue;
  } catch {
    output.appendLine(`[uvs] Registry miss (${label}): ${keyPath}`);
    return undefined;
  }
}

function parseRegistryQueryOutput(
  queryOutput: string,
  valueName: string
): string | undefined {
  const lines = queryOutput.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith(valueName)) {
      continue;
    }

    const match = trimmed.match(
      /^(.+?)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/
    );

    if (match?.[2]) {
      return match[2].trim();
    }
  }

  return undefined;
}

function extractExecutablePathFromCommand(commandValue: string): string | undefined {
  const trimmed = commandValue.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith("\"")) {
    const closingQuoteIndex = trimmed.indexOf("\"", 1);
    if (closingQuoteIndex > 1) {
      return trimmed.slice(1, closingQuoteIndex);
    }
    return undefined;
  }

  const firstSpace = trimmed.indexOf(" ");
  if (firstSpace > 0) {
    return trimmed.slice(0, firstSpace);
  }

  return trimmed;
}

function getRegExecutablePath(): string {
  const winDir = process.env.windir ?? "C:\\Windows";
  const regPath = path.join(winDir, "System32", "reg.exe");
  if (fs.existsSync(regPath)) {
    return regPath;
  }
  return "reg";
}

function normalizeEngineRootCandidate(candidate: string): string {
  return path.normalize(candidate.replace(/[\\/]+$/, ""));
}

function isWindowsAbsolutePath(candidate: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(candidate);
}

async function promptToOpenSettings(message: string): Promise<void> {
  const action = await showActionableErrorMessage(message, "Open Settings");

  if (action === "Open Settings") {
    await vscode.commands.executeCommand(
      "workbench.action.openSettings",
      CONFIG_SECTION
    );
  }
}

async function setupAndroidSdk(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  const setupBatPath = resolveSetupAndroidBatPath(projectPath, output);
  if (!setupBatPath || !fs.existsSync(setupBatPath)) {
    showPersistentErrorMessage(
      `${getSetupAndroidLabel()} was not found. Make sure the engine path is configured correctly, or set picoUeHelper.setupAndroidBatPath in settings.`
    );
    return;
  }

  const detectedVersions = parseAndroidVersionsFromSetupScript(setupBatPath, output);
  if (!detectedVersions) {
    showPersistentErrorMessage(
      `Could not parse Android version requirements from ${getSetupAndroidLabel()}. Make sure the current engine script format is supported.`
    );
    return;
  }

  const engineRoot = resolveEngineRoot(projectPath, output) ?? "";
  const nonInteractive = vscode.workspace
    .getConfiguration(CONFIG_SECTION)
    .get("androidNonInteractive", true);

  const args: string[] = [
    detectedVersions.platformVersion,
    detectedVersions.buildToolsVersion,
    detectedVersions.cmakeVersion,
    detectedVersions.ndkVersion
  ];
  if (nonInteractive) {
    args.push("-noninteractive");
  }

  const command = buildScriptCommand(setupBatPath, args);
  output.appendLine(`[android] Command: ${command}`);
  const result = await runManagedOperation(
    {
      kind: "setup-android-sdk",
      label: "Android SDK Setup",
      progressTitle: "Configuring Android SDK",
      terminalName: "UE Setup Android SDK",
      execution: createBuildScriptProcessExecution(
        setupBatPath,
        args,
        path.dirname(setupBatPath)
      )
    },
    output
  );

  if (!result) {
    return;
  }

  if (result.state !== "completed") {
    showManagedOperationResult(
      result,
      "Android SDK setup completed.",
      "Android SDK setup was cancelled.",
      "Android SDK setup failed"
    );
    return;
  }

  const resolvedEnvironment = resolveAndroidEnvironmentAfterSetup(
    detectedVersions,
    output
  );
  if (!resolvedEnvironment) {
    showPersistentErrorMessage(
      "SetupAndroid completed, but no valid Android environment variables could be resolved from the Unreal script rules. Make sure the Unreal script configured the SDK correctly."
    );
    return;
  }

  if (
    !validateAndroidSdkMatchesRequirements(
      resolvedEnvironment.sdkRoot,
      detectedVersions,
      output
    )
  ) {
    showPersistentErrorMessage(
      `The detected Android SDK does not satisfy the version requirements parsed from ${getSetupAndroidLabel()}. Local config was not written. Fix the Android environment to match the Unreal script requirements and try again.`
    );
    return;
  }

  const localConfig: AndroidConfig = {
    platformVersion: detectedVersions.platformVersion,
    buildToolsVersion: detectedVersions.buildToolsVersion,
    cmakeVersion: detectedVersions.cmakeVersion,
    ndkVersion: detectedVersions.ndkVersion,
    sdkRoot: resolvedEnvironment.sdkRoot,
    androidHome: resolvedEnvironment.androidHome,
    ndkRoot: resolvedEnvironment.ndkRoot,
    javaHome: resolvedEnvironment.javaHome,
    engineRoot,
    setupBatPath
  };
  saveAndroidConfigToFile(localConfig, projectPath, output);

  showManagedOperationResult(
    result,
    "Android SDK setup completed.",
    "Android SDK setup was cancelled.",
    "Android SDK setup failed"
  );
}

function saveAndroidConfigToFile(
  config: AndroidConfig,
  projectPath: string,
  output: vscode.OutputChannel
): boolean {
  try {
    const configDir = path.dirname(projectPath);
    const configPath = path.join(configDir, LOCAL_CONFIG_FILE);
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    output.appendLine(`[android] Config: saved ${configPath}`);
    return true;
  } catch (error) {
    output.appendLine(`[android] Config: save failed ${error}`);
    return false;
  }
}

function isAndroidPlaceholderValue(value: string | undefined): boolean {
  if (!value) {
    return true;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 || /^%\d+$/.test(trimmed);
}

function normalizeAndroidConfig(config: Partial<AndroidConfig>): AndroidConfig {
  const platformVersion = String(config.platformVersion ?? "").trim();
  const buildToolsVersion = String(config.buildToolsVersion ?? "").trim();
  const cmakeVersion = String(config.cmakeVersion ?? "").trim();
  const ndkVersion = String(config.ndkVersion ?? "").trim();
  const sdkRoot = String(config.sdkRoot ?? "").trim();
  const androidHome = String(config.androidHome ?? "").trim() || sdkRoot;
  const ndkRoot = String(config.ndkRoot ?? "").trim() || path.join(sdkRoot, "ndk", ndkVersion);

  return {
    platformVersion,
    buildToolsVersion,
    cmakeVersion,
    ndkVersion,
    sdkRoot,
    androidHome,
    ndkRoot,
    javaHome: String(config.javaHome ?? "").trim(),
    engineRoot: String(config.engineRoot ?? "").trim(),
    setupBatPath: String(config.setupBatPath ?? "").trim()
  };
}

function resolveAndroidEnvironmentAfterSetup(
  requirements: AndroidVersionRequirements,
  output: vscode.OutputChannel
): AndroidResolvedEnvironment | undefined {
  const sdkRoot = resolveAndroidSdkRootBySetupRules(output);
  if (!sdkRoot) {
    return undefined;
  }

  if (IS_WINDOWS) {
    const studioPath = resolveWindowsAndroidStudioPath(output);
    if (!studioPath) {
      return undefined;
    }

    const existingAndroidHome = process.env.ANDROID_HOME?.trim();
    const existingJavaHome = process.env.JAVA_HOME?.trim();
    return {
      sdkRoot,
      androidHome: existingAndroidHome
        ? path.normalize(existingAndroidHome)
        : sdkRoot,
      ndkRoot: path.join(sdkRoot, "ndk", requirements.ndkVersion),
      javaHome: existingJavaHome
        ? path.normalize(existingJavaHome)
        : path.normalize(path.join(studioPath, "jbr"))
    };
  }

  if (IS_MACOS) {
    const studioPath = resolveMacAndroidStudioPath(output);
    if (!studioPath) {
      return undefined;
    }

    return {
      sdkRoot,
      androidHome: sdkRoot,
      ndkRoot: path.join(sdkRoot, "ndk", requirements.ndkVersion),
      javaHome: path.normalize(
        path.join(studioPath, "Contents", "jbr", "Contents", "Home")
      )
    };
  }

  return undefined;
}

function resolveAndroidSdkRootBySetupRules(
  output: vscode.OutputChannel
): string | undefined {
  if (IS_MACOS) {
    const configuredSdkPath = process.env.STUDIO_SDK_PATH?.trim();
    if (configuredSdkPath) {
      return path.normalize(configuredSdkPath);
    }

    const homeDir = process.env.HOME?.trim();
    if (homeDir) {
      const localSdkPath = path.join(homeDir, "Library", "Android", "sdk");
      if (fs.existsSync(localSdkPath)) {
        return localSdkPath;
      }
    }

    return undefined;
  }

  const registrySdkPath = queryRegistryValue(
    "HKEY_LOCAL_MACHINE\\SOFTWARE\\Android Studio",
    "SdkPath",
    output,
    "Android Studio SdkPath"
  );
  if (registrySdkPath) {
    return path.normalize(registrySdkPath);
  }

  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const localSdkPath = path.join(localAppData, "Android", "Sdk");
    if (fs.existsSync(localSdkPath)) {
      return localSdkPath;
    }
  }

  const androidHome = process.env.ANDROID_HOME?.trim();
  if (androidHome) {
    return path.normalize(androidHome);
  }

  return undefined;
}

function resolveWindowsAndroidStudioPath(
  output: vscode.OutputChannel
): string | undefined {
  const registryStudioPath = queryRegistryValue(
    "HKEY_LOCAL_MACHINE\\SOFTWARE\\Android Studio",
    "Path",
    output,
    "Android Studio Path"
  );
  if (registryStudioPath) {
    return path.normalize(registryStudioPath);
  }

  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const toolboxPath = path.join(localAppData, "Programs", "Android Studio");
    if (fs.existsSync(toolboxPath)) {
      return toolboxPath;
    }
  }

  return undefined;
}

function resolveMacAndroidStudioPath(
  output: vscode.OutputChannel
): string | undefined {
  const homeDir = process.env.HOME?.trim();
  const candidates = [
    homeDir ? path.join(homeDir, "Applications", "Android Studio.app") : "",
    path.join("/Applications", "Android Studio.app")
  ].filter((candidate) => candidate.length > 0);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function loadAndroidConfigFromFile(projectPath: string, output: vscode.OutputChannel): AndroidConfig | undefined {
  try {
    const configDir = path.dirname(projectPath);
    const configPath = path.join(configDir, LOCAL_CONFIG_FILE);
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, "utf8");
      const config = normalizeAndroidConfig(JSON.parse(content) as Partial<AndroidConfig>);
      const requiredValues = [
        config.platformVersion,
        config.buildToolsVersion,
        config.cmakeVersion,
        config.ndkVersion,
        config.sdkRoot,
        config.androidHome,
        config.ndkRoot,
        config.setupBatPath
      ];
      if (requiredValues.some((value) => isAndroidPlaceholderValue(value))) {
        output.appendLine(
          `[android] Config: ignored incomplete ${configPath}`
        );
        return undefined;
      }
      output.appendLine(`[android] Config: local ${configPath}`);
      return config;
    }
  } catch (error) {
    output.appendLine(`[android] Config: load failed ${error}`);
  }
  return undefined;
}

function loadValidatedAndroidConfig(
  projectPath: string,
  output: vscode.OutputChannel
): AndroidConfigResolution | undefined {
  const currentEngineRoot = resolveEngineRoot(projectPath, output);
  const localConfig = loadAndroidConfigFromFile(projectPath, output);

  if (localConfig) {
    if (
      currentEngineRoot &&
      localConfig.engineRoot &&
      path.normalize(currentEngineRoot).toLowerCase() !==
        path.normalize(localConfig.engineRoot).toLowerCase()
    ) {
      output.appendLine(
        `[android] Config: engine mismatch current=${currentEngineRoot} | config=${localConfig.engineRoot}`
      );
      showPersistentWarningMessage(
        "The current engine differs from the engine recorded in the local Android config. The local config will still be used first."
      );
    }

    return {
      config: localConfig,
      source: "local-file"
    };
  }

  output.appendLine(
    "[android] Probe: host"
  );

  const setupBatPath = resolveSetupAndroidBatPath(projectPath, output);
  if (!setupBatPath || !fs.existsSync(setupBatPath)) {
    showPersistentErrorMessage(
      `No local Android config was found, and ${getSetupAndroidLabel()} could not be located to parse the current engine requirements. Configure the engine path or run UE: Setup Android SDK first.`
    );
    return undefined;
  }

  const detectedVersions = parseAndroidVersionsFromSetupScript(setupBatPath, output);
  if (!detectedVersions) {
    showPersistentErrorMessage(
      `No local Android config was found, and Android version requirements could not be parsed from ${getSetupAndroidLabel()}. Run UE: Setup Android SDK first, or make sure the engine script format is supported.`
    );
    return undefined;
  }

  const resolvedEnvironment = resolveAndroidEnvironmentAfterSetup(
    detectedVersions,
    output
  );
  if (!resolvedEnvironment) {
    showPersistentErrorMessage(
      "No local Android config was found, and no usable Android environment could be detected on this machine. Fix the host environment or run UE: Setup Android SDK manually."
    );
    return undefined;
  }

  if (
    !validateAndroidSdkMatchesRequirements(
      resolvedEnvironment.sdkRoot,
      detectedVersions,
      output
    )
  ) {
    showPersistentErrorMessage(
      `The Android environment on this machine does not satisfy the version requirements parsed from ${getSetupAndroidLabel()}. Fix the host environment or run UE: Setup Android SDK to generate local config.`
    );
    return undefined;
  }

  const fallbackConfig = normalizeAndroidConfig({
    platformVersion: detectedVersions.platformVersion,
    buildToolsVersion: detectedVersions.buildToolsVersion,
    cmakeVersion: detectedVersions.cmakeVersion,
    ndkVersion: detectedVersions.ndkVersion,
    sdkRoot: resolvedEnvironment.sdkRoot,
    androidHome: resolvedEnvironment.androidHome,
    ndkRoot: resolvedEnvironment.ndkRoot,
    javaHome: resolvedEnvironment.javaHome,
    engineRoot: currentEngineRoot ?? "",
    setupBatPath
  });

  output.appendLine(
    "[android] Probe: ready"
  );

  return {
    config: fallbackConfig,
    source: "host-environment"
  };
}

function parseAndroidVersionsFromSetupScript(
  setupBatPath: string,
  output: vscode.OutputChannel
): AndroidVersionRequirements | undefined {
  try {
    const primaryContent = fs.readFileSync(setupBatPath, "utf8");
    const primaryVersions = parseAndroidVersionsFromScriptContent(primaryContent);
    if (primaryVersions) {
      logParsedAndroidVersions(setupBatPath, primaryVersions, output);
      return primaryVersions;
    }

    if (IS_MACOS && setupBatPath.toLowerCase().endsWith(".command")) {
      const fallbackShPath = path.join(
        path.dirname(setupBatPath),
        path.basename(MAC_SETUP_ANDROID_SH_RELATIVE_PATH)
      );
      output.appendLine(
        `[android] Parse: fallback ${path.basename(fallbackShPath)}`
      );

      if (fs.existsSync(fallbackShPath)) {
        const fallbackContent = fs.readFileSync(fallbackShPath, "utf8");
        const fallbackVersions = parseAndroidVersionsFromScriptContent(fallbackContent);
        if (fallbackVersions) {
          logParsedAndroidVersions(fallbackShPath, fallbackVersions, output);
          return fallbackVersions;
        }

        output.appendLine(
          `[android] Parse: failed ${path.basename(fallbackShPath)}`
        );
      } else {
        output.appendLine(
          `[android] Parse: missing ${path.basename(fallbackShPath)}`
        );
      }
    }

    output.appendLine(
      `[android] Parse: failed ${path.basename(setupBatPath)}`
    );
    return undefined;
  } catch (error) {
    output.appendLine(`[android] Parse: error ${error}`);
    return undefined;
  }
}

function parseAndroidVersionsFromScriptContent(
  content: string
): AndroidVersionRequirements | undefined {
  const platformMatch =
    content.match(/^\s*if\s+"%PLATFORMS_VERSION%"\s*==\s*""\s+SET\s+PLATFORMS_VERSION=([^\r\n]+)/im) ??
    content.match(/^\s*PLATFORMS_VERSION="([^"\r\n]+)"/im);
  const buildToolsMatch =
    content.match(/^\s*if\s+"%BUILDTOOLS_VERSION%"\s*==\s*""\s+SET\s+BUILDTOOLS_VERSION=([^\r\n]+)/im) ??
    content.match(/^\s*BUILDTOOLS_VERSION="([^"\r\n]+)"/im);
  const cmakeMatch =
    content.match(/^\s*if\s+"%CMAKE_VERSION%"\s*==\s*""\s+SET\s+CMAKE_VERSION=([^\r\n]+)/im) ??
    content.match(/^\s*CMAKE_VERSION="([^"\r\n]+)"/im);
  const ndkMatch =
    content.match(/^\s*if\s+"%NDK_VERSION%"\s*==\s*""\s+SET\s+NDK_VERSION=([^\r\n]+)/im) ??
    content.match(/^\s*NDK_VERSION="([^"\r\n]+)"/im);

  const versions: AndroidVersionRequirements = {
    platformVersion: normalizeAndroidVersionValue(platformMatch?.[1]),
    buildToolsVersion: normalizeAndroidVersionValue(buildToolsMatch?.[1]),
    cmakeVersion: normalizeAndroidVersionValue(cmakeMatch?.[1]),
    ndkVersion: normalizeAndroidVersionValue(ndkMatch?.[1])
  };

  if (
    isAndroidPlaceholderValue(versions.platformVersion) ||
    isAndroidPlaceholderValue(versions.buildToolsVersion) ||
    isAndroidPlaceholderValue(versions.cmakeVersion) ||
    isAndroidPlaceholderValue(versions.ndkVersion)
  ) {
    return undefined;
  }

  return versions;
}

function normalizeAndroidVersionValue(value: string | undefined): string {
  return value?.trim().replace(/"/g, "").replace(/'/g, "") ?? "";
}

function logParsedAndroidVersions(
  sourcePath: string,
  versions: AndroidVersionRequirements,
  output: vscode.OutputChannel
): void {
  output.appendLine(
    `[android] Requirements: ${path.basename(sourcePath)} | ${versions.platformVersion} | BuildTools ${versions.buildToolsVersion} | CMake ${versions.cmakeVersion} | NDK ${versions.ndkVersion}`
  );
}

function validateAndroidSdkMatchesRequirements(
  sdkRoot: string,
  requirements: AndroidVersionRequirements,
  output: vscode.OutputChannel
): boolean {
  const requiredPaths = [
    {
      label: "Platform",
      expected: requirements.platformVersion,
      filePath: path.join(sdkRoot, "platforms", requirements.platformVersion)
    },
    {
      label: "BuildTools",
      expected: requirements.buildToolsVersion,
      filePath: path.join(sdkRoot, "build-tools", requirements.buildToolsVersion)
    },
    {
      label: "CMake",
      expected: requirements.cmakeVersion,
      filePath: path.join(sdkRoot, "cmake", requirements.cmakeVersion)
    },
    {
      label: "NDK",
      expected: requirements.ndkVersion,
      filePath: path.join(sdkRoot, "ndk", requirements.ndkVersion)
    }
  ];

  let allMatched = true;
  const missingLabels: string[] = [];
  for (const requiredPath of requiredPaths) {
    if (fs.existsSync(requiredPath.filePath)) {
      continue;
    }

    missingLabels.push(`${requiredPath.label} ${requiredPath.expected}`);
    output.appendLine(
      `[android] Check: missing ${requiredPath.label} ${requiredPath.expected} -> ${requiredPath.filePath}`
    );
    allMatched = false;
  }

  if (allMatched) {
    output.appendLine("[android] Check: ok");
  } else {
    output.appendLine(`[android] Check: missing ${missingLabels.join(", ")}`);
  }

  return allMatched;
}

async function buildWin64Editor(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  if (!(await saveAllFilesBeforeBuild("Build Editor", output))) {
    return;
  }

  logBuildMode(output, "full-build", projectPath);

  const buildScriptPath = resolveBuildBatchPath(projectPath, output);
  if (!buildScriptPath || !fs.existsSync(buildScriptPath)) {
    showPersistentErrorMessage(
      `${getBuildScriptLabel()} was not found. Make sure the engine path is configured correctly, or set picoUeHelper.buildBatchPath in settings.`
    );
    return;
  }

  const projectName = path.basename(projectPath, ".uproject");
  const editorTarget = `${projectName}Editor`;
  const command = IS_WINDOWS
    ? buildScriptCommand(buildScriptPath, [
        editorTarget,
        "Win64",
        "Development",
        `-Project=${projectPath}`,
        "-WaitMutex",
        "-FromMsBuild",
        "-architecture=x64",
        "-NoUBA"
      ])
    : buildScriptCommand(buildScriptPath, [
        editorTarget,
        "Mac",
        "Development",
        `-Project=${projectPath}`,
        projectPath,
        "-architecture=arm64",
        "-IgnoreJunk",
        "-NoUBA"
      ]);
  output.appendLine(`[build] Cmd: ${command}`);
  const result = await runManagedOperation(
    {
      kind: "build-editor",
      label: IS_WINDOWS ? "Windows Editor Build" : "macOS Editor Build",
      progressTitle: `Building ${IS_WINDOWS ? "Windows Editor" : "macOS Editor"}`,
      terminalName: getTerminalNameForBuildMode("full-build"),
      execution: createBuildScriptProcessExecution(
        buildScriptPath,
        IS_WINDOWS
          ? [
              editorTarget,
              "Win64",
              "Development",
              `-Project=${projectPath}`,
              "-WaitMutex",
              "-FromMsBuild",
              "-architecture=x64",
              "-NoUBA"
            ]
          : [
              editorTarget,
              "Mac",
              "Development",
              `-Project=${projectPath}`,
              projectPath,
              "-architecture=arm64",
              "-IgnoreJunk",
              "-NoUBA"
            ],
        path.dirname(buildScriptPath)
      )
    },
    output
  );

  if (!result) {
    return;
  }

  showManagedOperationResult(
    result,
    `${IS_WINDOWS ? "Windows Editor" : "macOS Editor"} build completed.`,
    `${IS_WINDOWS ? "Windows Editor" : "macOS Editor"} build was cancelled.`,
    `${IS_WINDOWS ? "Windows Editor" : "macOS Editor"} build failed`
  );
}

async function triggerLiveCoding(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  if (!IS_WINDOWS) {
    showPersistentWarningMessage("Triggering Live Coding is currently supported on Windows only.");
    return;
  }

  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  await triggerLiveCodingForProject(projectPath, output);
}

async function triggerLiveCodingForProject(
  projectPath: string,
  output: vscode.OutputChannel,
  options?: {
    skipSave?: boolean;
    runningEditor?: RunningEditorState;
  }
): Promise<void> {
  if (!IS_WINDOWS) {
    showPersistentWarningMessage("Triggering Live Coding is currently supported on Windows only.");
    return;
  }

  if (!options?.skipSave && !(await saveAllFilesBeforeBuild("Live Coding", output))) {
    return;
  }

  const runningEditor =
    options?.runningEditor ?? detectRunningEditorState(projectPath, output);
  if (!runningEditor) {
    showPersistentErrorMessage(
      `No Unreal Editor process exactly matching ${path.basename(projectPath)} was found. Make sure the project editor is open and the project is loaded.`
    );
    return;
  }

  logBuildMode(output, "live-coding-manual", projectPath);
  output.appendLine("[live-coding] Trigger source: manual command");
  output.appendLine(
    `[live-coding] Triggering Live Coding for project: ${projectPath} (PID ${runningEditor.processId}, matched by ${runningEditor.matchedBy}).`
  );

  showLiveCodingTerminalNotice(projectPath);

  try {
    const result = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildLiveCodingPowerShellScript(projectPath, runningEditor)
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000
      }
    );

    if (result.trim()) {
      output.appendLine(result.trim());
    }

    showAutoDismissSuccessMessage("Live Coding was triggered. Check the UE Live Coding Console for results.");
  } catch (error) {
    const message = formatProcessError(error);
    output.appendLine(`[live-coding] Failed to trigger Live Coding: ${message}`);
    showPersistentErrorMessage(`Failed to trigger Live Coding: ${message}`);
  }
}

async function buildAndroid(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  if (!(await saveAllFilesBeforeBuild("Build Android", output))) {
    return;
  }

  logBuildMode(output, "android-build", projectPath);

  const buildScriptPath = resolveBuildBatchPath(projectPath, output);
  if (!buildScriptPath || !fs.existsSync(buildScriptPath)) {
    showPersistentErrorMessage(
      `${getBuildScriptLabel()} was not found. Make sure the engine path is configured correctly, or set picoUeHelper.buildBatchPath in settings.`
    );
    return;
  }

  const projectName = path.basename(projectPath, ".uproject");
  const androidConfigResolution = loadValidatedAndroidConfig(projectPath, output);
  if (!androidConfigResolution) {
    return;
  }

  const {
    config: localConfig,
    source: configSource
  } = androidConfigResolution;
  const sdkRoot = localConfig.sdkRoot;
  const androidHome = localConfig.androidHome;
  const ndkRoot = localConfig.ndkRoot;
  const ndkVersion = localConfig.ndkVersion;
  const javaHome = localConfig.javaHome;
  output.appendLine(
    `[build] Android: ${
      configSource === "local-file" ? "local" : "host"
    } | SdkRoot=${sdkRoot} | NdkVersion=${ndkVersion}`
  );
  const buildArgs = IS_WINDOWS
    ? [
        projectName,
        "Android",
        "Development",
        `-Project=${projectPath}`,
        "-WaitMutex"
      ]
    : [
        projectName,
        "Android",
        "Development",
        `-Project=${projectPath}`,
        "-WaitMutex",
        "-NoUBA",
        "-IgnoreJunk"
      ];
  const command = buildScriptCommand(buildScriptPath, buildArgs);
  output.appendLine(`[build] Command: ${command}`);

  const result = await runManagedOperation(
    {
      kind: "build-android",
      label: "Android Build",
      progressTitle: "Building Android",
      terminalName: getTerminalNameForBuildMode("android-build"),
      execution: createBuildScriptProcessExecution(
        buildScriptPath,
        buildArgs,
        path.dirname(buildScriptPath),
        buildAndroidEnvironment(sdkRoot, androidHome, ndkRoot, javaHome)
      )
    },
    output
  );

  if (!result) {
    return;
  }

  showManagedOperationResult(
    result,
    "Android build completed.",
    "Android build was cancelled.",
    "Android build failed"
  );
}

async function packageAndroidApk(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  if (!(await saveAllFilesBeforeBuild("Package Android APK", output))) {
    return;
  }

  const runUATPath = resolveRunUATPath(projectPath, output);
  if (!runUATPath || !fs.existsSync(runUATPath)) {
    showPersistentErrorMessage(
      `${getRunUATLabel()} was not found. Make sure the engine path is configured correctly, or set picoUeHelper.buildBatchPath in settings.`
    );
    return;
  }

  const editorCmdPath = resolveUnrealEditorCmdPath(projectPath, output);
  if (!editorCmdPath || !fs.existsSync(editorCmdPath)) {
    showPersistentErrorMessage(
      `${getEditorCmdLabel()} was not found. Make sure the engine path is configured correctly.`
    );
    return;
  }

  const androidConfigResolution = loadValidatedAndroidConfig(projectPath, output);
  if (!androidConfigResolution) {
    return;
  }

  const {
    config: androidConfig,
    source: configSource
  } = androidConfigResolution;
  output.appendLine(
    `[package-android] Android: ${
      configSource === "local-file" ? "local" : "host"
    } | SdkRoot=${androidConfig.sdkRoot} | NdkVersion=${androidConfig.ndkVersion}`
  );

  const projectName = path.basename(projectPath, ".uproject");
  const projectDirectory = path.dirname(projectPath);
  const args = [
    `-ScriptsForProject=${projectPath}`,
    "Turnkey",
    "-command=VerifySdk",
    "-platform=Android",
    "-UpdateIfNeeded",
    `-project=${projectPath}`,
    "BuildCookRun",
    "-nop4",
    "-utf8output",
    "-nocompileeditor",
    "-skipbuildeditor",
    "-cook",
    `-project=${projectPath}`,
    `-target=${projectName}`,
    `-unrealexe=${editorCmdPath}`,
    "-platform=Android",
    "-cookflavor=ASTC",
    "-installed",
    "-zenstore",
    "-SkipCookingErrorSummary",
    "-stage",
    "-archive",
    "-package",
    "-build",
    "-pak",
    "-iostore",
    "-compressed",
    "-prereqs",
    `-archivedirectory=${projectDirectory}`,
    "-clientconfig=Development",
    "-nocompile",
    "-nocompileuat"
  ];
  const command = buildScriptCommand(runUATPath, args);
  output.appendLine(`[package-android] Command: ${command}`);

  const result = await runManagedOperation(
    {
      kind: "package-android-apk",
      label: "Android APK Packaging",
      progressTitle: "Packaging Android APK",
      terminalName: "UE Package Android APK",
      execution: createBuildScriptProcessExecution(
        runUATPath,
        args,
        projectDirectory,
        buildAndroidEnvironment(
          androidConfig.sdkRoot,
          androidConfig.androidHome,
          androidConfig.ndkRoot,
          androidConfig.javaHome
        )
      )
    },
    output
  );

  if (!result) {
    return;
  }

  showManagedOperationResult(
    result,
    "Android APK packaging completed.",
    "Android APK packaging was cancelled.",
    "Android APK packaging failed"
  );
}

async function installApkAndStartLogcat(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  if (activeManagedOperation) {
    await notifyManagedOperationAlreadyRunning(activeManagedOperation, output);
    return;
  }

  if (activeDeviceInstallLogcatSession) {
    output.show(true);
    showAutoDismissInfoMessage(
      "An APK install and adb logcat session is already running."
    );
    return;
  }

  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  const androidConfigResolution = loadValidatedAndroidConfig(projectPath, output);
  if (!androidConfigResolution) {
    return;
  }

  const installScriptPath = resolveAndroidInstallScriptPath(projectPath, output);
  if (!installScriptPath || !fs.existsSync(installScriptPath)) {
    showPersistentErrorMessage(
      `Packaged install script not found. Checked: ${getAndroidInstallScriptCandidates(projectPath).join(
        ", "
      )}. Run UE: Package Android APK first.`
    );
    return;
  }

  const packageName = tryParsePackageNameFromInstallScript(installScriptPath);
  if (!packageName) {
    showPersistentErrorMessage(
      `Could not parse the Android package name from ${path.basename(
        installScriptPath
      )}.`
    );
    return;
  }

  const adbPath = resolveAdbPath(androidConfigResolution.config.sdkRoot);
  if (!fs.existsSync(adbPath)) {
    showPersistentErrorMessage(
      `adb was not found at ${adbPath}. Check the Android SDK path first.`
    );
    return;
  }

  const deviceSerial = await resolveConnectedDeviceSerial(adbPath, output);
  if (!deviceSerial) {
    showPersistentErrorMessage(
      "No Android device was selected for this APK install and adb logcat session."
    );
    return;
  }

  const session: DeviceInstallLogcatSession = {
    label: "APK Install And Logcat",
    projectPath,
    packageName,
    adbPath,
    deviceSerial,
    cancellationRequested: false
  };
  activeDeviceInstallLogcatSession = session;

  output.show(true);
  output.appendLine(
    `[device] Install script: ${installScriptPath}`
  );
  output.appendLine(`[device] Package: ${packageName}`);
  output.appendLine(`[device] adb: ${adbPath}`);
  output.appendLine(`[device] Device: ${deviceSerial}`);

  let cancellationDisposable: vscode.Disposable | undefined;
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Installing APK and starting adb logcat",
        cancellable: true
      },
      async (progress, token) => {
        progress.report({
          message: "Installing the packaged APK on the connected Android device."
        });

        cancellationDisposable = token.onCancellationRequested(() => {
          void cancelDeviceInstallLogcatSession(output, false);
        });

        await runInstallScriptForDeviceSession(session, installScriptPath, output);

        if (session.cancellationRequested) {
          return;
        }

        progress.report({
          message: "Launching the installed app on the device."
        });

        waitForAdbDevice(adbPath, deviceSerial);
        clearAdbLogcat(adbPath, output, deviceSerial);
        launchAndroidApp(adbPath, packageName, output, deviceSerial);

        if (session.cancellationRequested) {
          return;
        }

        progress.report({
          message:
            "Streaming adb logcat. Cancel to stop the app and pause log capture."
        });

        await runAdbLogcatForDeviceSession(session, output);
      }
    );

    if (session.cancellationRequested) {
      showAutoDismissInfoMessage(
        "Stopped the app and paused adb logcat capture."
      );
      return;
    }

    showAutoDismissInfoMessage("adb logcat capture ended.");
  } catch (error) {
    if (session.cancellationRequested) {
      showAutoDismissInfoMessage(
        "Stopped the app and paused adb logcat capture."
      );
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(
      `[device] Failed to install APK and start logcat: ${message}`
    );
    showPersistentErrorMessage(
      `Failed to install APK and start logcat: ${message}`
    );
  } finally {
    cancellationDisposable?.dispose();

    if (activeDeviceInstallLogcatSession === session) {
      activeDeviceInstallLogcatSession = undefined;
    }
  }
}

async function installApkAndStartInsightsTrace(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  if (activeManagedOperation) {
    await notifyManagedOperationAlreadyRunning(activeManagedOperation, output);
    return;
  }

  if (activeDeviceInstallLogcatSession) {
    output.show(true);
    showAutoDismissInfoMessage(
      "An APK install and adb logcat session is already running."
    );
    return;
  }

  if (activeInsightsTraceSession) {
    output.show(true);
    showAutoDismissInfoMessage(
      "An Unreal Insights trace session is already running."
    );
    return;
  }

  const projectPath = await resolveUprojectPath(uri, output);
  if (!projectPath) {
    return;
  }

  const androidConfigResolution = loadValidatedAndroidConfig(projectPath, output);
  if (!androidConfigResolution) {
    return;
  }

  const installScriptPath = resolveAndroidInstallScriptPath(projectPath, output);
  if (!installScriptPath || !fs.existsSync(installScriptPath)) {
    showPersistentErrorMessage(
      `Packaged install script not found. Checked: ${getAndroidInstallScriptCandidates(projectPath).join(
        ", "
      )}. Run UE: Package Android APK first.`
    );
    return;
  }

  const packageName = tryParsePackageNameFromInstallScript(installScriptPath);
  if (!packageName) {
    showPersistentErrorMessage(
      `Could not parse the Android package name from ${path.basename(
        installScriptPath
      )}.`
    );
    return;
  }

  const adbPath = resolveAdbPath(androidConfigResolution.config.sdkRoot);
  if (!fs.existsSync(adbPath)) {
    showPersistentErrorMessage(
      `adb was not found at ${adbPath}. Check the Android SDK path first.`
    );
    return;
  }

  const deviceSerial = await resolveConnectedDeviceSerial(adbPath, output);
  if (!deviceSerial) {
    showPersistentErrorMessage(
      "No Android device was selected for this Unreal Insights trace session."
    );
    return;
  }

  const traceServerPath = resolveUnrealTraceServerPath(projectPath, output);
  if (!traceServerPath || !fs.existsSync(traceServerPath)) {
    showPersistentErrorMessage(
      `${getUnrealTraceServerLabel()} was not found. Make sure the engine path is configured correctly.`
    );
    return;
  }

  const insightsPath = resolveUnrealInsightsPath(projectPath, output);
  if (!insightsPath || !fs.existsSync(insightsPath)) {
    showPersistentErrorMessage(
      `${getUnrealInsightsLabel()} was not found. Make sure the engine path is configured correctly.`
    );
    return;
  }

  const projectName = path.basename(projectPath, ".uproject");
  const commandLinePath = buildAndroidInsightsCommandLinePath(
    projectName,
    packageName
  );
  const traceArguments = buildDefaultUnrealInsightsTraceArguments(projectName);
  const session: InsightsTraceSession = {
    label: "APK Install And Insights Trace",
    projectPath,
    projectName,
    packageName,
    adbPath,
    deviceSerial,
    commandLinePath,
    cancellationRequested: false
  };
  activeInsightsTraceSession = session;

  output.show(true);
  output.appendLine(`[trace] Install script: ${installScriptPath}`);
  output.appendLine(`[trace] Project: ${projectName}`);
  output.appendLine(`[trace] Package: ${packageName}`);
  output.appendLine(`[trace] Device: ${deviceSerial}`);
  output.appendLine(`[trace] UECommandLine: ${commandLinePath}`);
  output.appendLine(`[trace] Arguments: ${traceArguments}`);

  let cancellationDisposable: vscode.Disposable | undefined;
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Installing APK and starting Unreal Insights trace",
        cancellable: true
      },
      async (progress, token) => {
        progress.report({
          message: "Installing the packaged APK on the connected Android device."
        });

        cancellationDisposable = token.onCancellationRequested(() => {
          void cancelInsightsTraceSession(output, false);
        });

        await runInstallScriptForInsightsTraceSession(
          session,
          installScriptPath,
          output
        );

        if (session.cancellationRequested) {
          return;
        }

        progress.report({
          message:
            "Starting UnrealTraceServer, Unreal Insights, adb reverse, and trace command line."
        });

        startUnrealTraceServer(traceServerPath, output);
        launchDetachedExecutable(insightsPath, [], output, "UnrealInsights");
        waitForAdbDevice(adbPath, deviceSerial);
        configureAdbReverse(adbPath, deviceSerial, output);
        pushAndroidInsightsCommandLine(
          adbPath,
          deviceSerial,
          commandLinePath,
          traceArguments,
          output
        );

        if (session.cancellationRequested) {
          return;
        }

        progress.report({
          message: "Launching the packaged app with Unreal Insights trace enabled."
        });

        forceStopAndroidPackage(adbPath, packageName, output, deviceSerial);
        launchAndroidApp(adbPath, packageName, output, deviceSerial);

        if (session.cancellationRequested) {
          return;
        }

        progress.report({
          message:
            "Trace session is running. Cancel to stop the Android app and pause this trace."
        });

        await waitUntilInsightsTraceSessionCancelled(session);
      }
    );

    if (session.cancellationRequested) {
      showAutoDismissInfoMessage(
        "Stopped the Android app and paused the Unreal Insights trace session."
      );
      return;
    }
  } catch (error) {
    if (session.cancellationRequested) {
      showAutoDismissInfoMessage(
        "Stopped the Android app and paused the Unreal Insights trace session."
      );
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(
      `[trace] Failed to start Unreal Insights trace session: ${message}`
    );
    showPersistentErrorMessage(
      `Failed to start Unreal Insights trace session: ${message}`
    );
  } finally {
    cancellationDisposable?.dispose();

    if (activeInsightsTraceSession === session) {
      activeInsightsTraceSession = undefined;
    }
  }
}

async function packagePlugin(
  uri: vscode.Uri | undefined,
  output: vscode.OutputChannel
): Promise<void> {
  const pluginPath = await resolveUpluginPath(uri, output);
  if (!pluginPath) {
    return;
  }

  const projectPath = await resolveUprojectPath(vscode.Uri.file(pluginPath), output);
  if (!projectPath) {
    showPersistentErrorMessage(
      "Could not resolve a matching .uproject file from the selected .uplugin file."
    );
    return;
  }

  if (!(await saveAllFilesBeforeBuild("Package Plugin", output))) {
    return;
  }

  const pluginFile = parseUpluginFile(pluginPath, output);
  const runUATPath = resolveRunUATPath(projectPath, output);
  if (!runUATPath || !fs.existsSync(runUATPath)) {
    showPersistentErrorMessage(
      `${getRunUATLabel()} was not found. Make sure the engine path is configured correctly, or set picoUeHelper.buildBatchPath in settings.`
    );
    return;
  }

  const packageOutputPath = buildPluginPackageOutputPath(
    pluginPath,
    projectPath,
    pluginFile
  );
  const args = [
    "BuildPlugin",
    `-Plugin=${pluginPath}`,
    `-Package=${packageOutputPath}`,
    "-Rocket"
  ];
  const workingDirectory = resolveProjectWorkspaceRoot(projectPath);

  output.appendLine(
    `[plugin] Package: ${path.basename(pluginPath)} -> ${packageOutputPath}`
  );
  const androidConfigResolution = loadValidatedAndroidConfig(projectPath, output);
  if (!androidConfigResolution) {
    return;
  }

  const {
    config: androidConfig,
    source: configSource
  } = androidConfigResolution;
  output.appendLine(
    `[plugin] Android: ${
      configSource === "local-file" ? "local" : "host"
    } | SdkRoot=${androidConfig.sdkRoot} | NdkVersion=${androidConfig.ndkVersion}`
  );
  const env = buildAndroidEnvironment(
    androidConfig.sdkRoot,
    androidConfig.androidHome,
    androidConfig.ndkRoot,
    androidConfig.javaHome
  );

  const command = buildScriptCommand(runUATPath, args);
  output.appendLine(`[plugin] Command: ${command}`);

  const result = await runManagedOperation(
    {
      kind: "package-plugin",
      label: "Plugin Packaging",
      progressTitle: "Packaging plugin",
      terminalName: "UE Package Plugin",
      execution: createBuildScriptProcessExecution(
        runUATPath,
        args,
        workingDirectory,
        env
      )
    },
    output
  );

  if (!result) {
    return;
  }

  showManagedOperationResult(
    result,
    "Plugin packaging completed.",
    "Plugin packaging was cancelled.",
    "Plugin packaging failed"
  );
}

function resolveProjectWorkspaceRoot(projectPath: string): string {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(
    vscode.Uri.file(projectPath)
  );
  if (workspaceFolder) {
    return workspaceFolder.uri.fsPath;
  }

  return path.dirname(path.dirname(projectPath));
}

function buildPluginPackageOutputPath(
  pluginPath: string,
  projectPath: string,
  pluginFile: UpluginFile | undefined
): string {
  const pluginName = path.basename(pluginPath, ".uplugin");
  const baseDirectory = resolveProjectWorkspaceRoot(projectPath);
  const engineVersionLabel =
    toEngineVersionLabel(pluginFile?.EngineVersion) ?? "UE";
  return path.join(
    baseDirectory,
    "Packaged",
    `${pluginName}_${engineVersionLabel}`
  );
}

function toEngineVersionLabel(engineVersion: string | undefined): string | undefined {
  if (!engineVersion) {
    return undefined;
  }

  const match = engineVersion.trim().match(/(\d+)\.(\d+)/);
  if (!match) {
    return undefined;
  }

  return `UE${match[1]}${match[2]}`;
}

async function saveAllFilesBeforeBuild(
  buildLabel: string,
  output: vscode.OutputChannel
): Promise<boolean> {
  output.appendLine(`[build] Saving all dirty files before ${buildLabel}.`);

  const saved = await vscode.workspace.saveAll(false);
  if (!saved) {
    output.appendLine(`[build] Save all before ${buildLabel} was cancelled or failed.`);
    showPersistentWarningMessage(
      `Failed to save all files. ${buildLabel} was cancelled. Resolve unsaved files and try again.`
    );
    return false;
  }

  output.appendLine(`[build] Save all completed before ${buildLabel}.`);
  return true;
}

function createBuildScriptProcessExecution(
  scriptPath: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>
): vscode.ProcessExecution {
  const options: vscode.ProcessExecutionOptions = { cwd, env };

  if (IS_WINDOWS) {
    return new vscode.ProcessExecution(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildScriptCommand(scriptPath, args)
      ],
      options
    );
  }

  const useBash = scriptPath.toLowerCase().endsWith(".command");
  const executable = useBash ? "bash" : scriptPath;
  const executionArgs = useBash ? [scriptPath, ...args] : args;
  return new vscode.ProcessExecution(executable, executionArgs, options);
}

function buildAndroidEnvironment(
  sdkRoot: string,
  androidHome: string,
  ndkRoot: string,
  javaHome: string
): Record<string, string> {
  return toTaskEnvironment({
    ...process.env,
    ANDROID_SDK_ROOT: sdkRoot,
    ANDROID_HOME: androidHome,
    ANDROID_NDK_ROOT: ndkRoot,
    NDKROOT: ndkRoot,
    ...(javaHome ? { JAVA_HOME: javaHome } : {})
  });
}

function resolveAdbPath(sdkRoot: string): string {
  return path.join(
    sdkRoot,
    "platform-tools",
    IS_WINDOWS ? "adb.exe" : "adb"
  );
}

function buildAdbArgs(
  args: string[],
  deviceSerial?: string
): string[] {
  return deviceSerial ? ["-s", deviceSerial, ...args] : args;
}

type ConnectedAdbDevice = {
  serial: string;
  details: string;
};

type UtraceFileInfo = {
  filePath: string;
  mtimeMs: number;
};

function listConnectedAdbDevices(
  adbPath: string
): ConnectedAdbDevice[] {
  const output = execFileSync(adbPath, ["devices"], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("List of devices attached") &&
        /\tdevice$/.test(line)
    )
    .map((line) => {
      const [serial, ...rest] = line.split(/\s+/);
      return {
        serial,
        details: rest.join(" ")
      };
    });
}

async function resolveConnectedDeviceSerial(
  adbPath: string,
  output: vscode.OutputChannel
): Promise<string | undefined> {
  const devices = listConnectedAdbDevices(adbPath);
  if (devices.length === 0) {
    return undefined;
  }

  if (devices.length === 1) {
    output.appendLine(`[device] Using connected device ${devices[0].serial}.`);
    return devices[0].serial;
  }

  const pickedDevice = await vscode.window.showQuickPick(
    devices.map((device) => ({
      label: device.serial,
      description: device.details,
      device
    })),
    {
      placeHolder: "Select the Android device for this Unreal Insights trace session."
    }
  );
  return pickedDevice?.device.serial;
}

function getAndroidInstallScriptCandidates(projectPath: string): string[] {
  const projectDirectory = path.dirname(projectPath);
  const projectName = path.basename(projectPath, ".uproject");
  const scriptNames = IS_WINDOWS
    ? [`Install_${projectName}-arm64.bat`]
    : [
        `Install_${projectName}-arm64.command`,
        `Install_${projectName}-arm64.sh`
      ];
  const installDirectories = [
    path.join(
      projectDirectory,
      "Android_ASTC"
    ),
    path.join(
      projectDirectory,
      "Saved",
      "StagedBuilds",
      "Archive",
      "Android_ASTC"
    )
  ];

  return installDirectories.flatMap((directoryPath) =>
    scriptNames.map((scriptName) => path.join(directoryPath, scriptName))
  );
}

function buildInstallScriptInvocation(
  installScriptPath: string,
  deviceSerial?: string
): { command: string; args: string[] } {
  const deviceArgs = deviceSerial ? [deviceSerial] : [];
  if (IS_WINDOWS) {
    return {
      command: "cmd.exe",
      args: ["/c", installScriptPath, ...deviceArgs]
    };
  }

  return {
    command: "bash",
    args: [installScriptPath, ...deviceArgs]
  };
}

function runInstallScript(
  installScriptPath: string,
  deviceSerial: string | undefined,
  assignProcess: (child: ChildProcessWithoutNullStreams | undefined) => void,
  isCancelled: () => boolean,
  outputPrefix: string,
  output: vscode.OutputChannel
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const invocation = buildInstallScriptInvocation(
      installScriptPath,
      deviceSerial
    );
    const child = spawn(invocation.command, invocation.args, {
      cwd: path.dirname(installScriptPath),
      windowsHide: true
    });
    assignProcess(child);

    attachProcessOutput(child, outputPrefix, output);

    child.once("error", (error) => {
      assignProcess(undefined);
      reject(error);
    });

    child.once("close", (code) => {
      assignProcess(undefined);

      if (isCancelled()) {
        resolve();
        return;
      }

      if (code === 0) {
        resolve();
        return;
      }

      reject(
        new Error(
          `${path.basename(installScriptPath)} exited with code ${
            code ?? "unknown"
          }.`
        )
      );
    });
  });
}

function resolveAndroidInstallScriptPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const candidates = getAndroidInstallScriptCandidates(projectPath);
  const resolved = candidates.find((candidate) => fs.existsSync(candidate));
  if (resolved) {
    output.appendLine(`[device] Using install script: ${resolved}`);
  }
  return resolved;
}

function tryParsePackageNameFromInstallScript(
  installScriptPath: string
): string | undefined {
  const content = fs.readFileSync(installScriptPath, "utf8");
  const match = content.match(
    /(?:uninstall|pm\s+list\s+packages|pm\s+grant)\s+([A-Za-z0-9._]+)/i
  );
  return match?.[1];
}

function buildAndroidInsightsCommandLinePath(
  projectName: string,
  packageName: string
): string {
  return `/sdcard/Android/data/${packageName}/files/UnrealGame/${projectName}/UECommandLine.txt`;
}

function buildDefaultUnrealInsightsTraceArguments(
  projectName: string
): string {
  return `../../../${projectName}/${projectName}.uproject -tracehost=127.0.0.1 -trace=Bookmark,Frame,CPU,GPU,LoadTime,File -statnamedevents`;
}

async function runInstallScriptForDeviceSession(
  session: DeviceInstallLogcatSession,
  installScriptPath: string,
  output: vscode.OutputChannel
): Promise<void> {
  await runInstallScript(
    installScriptPath,
    session.deviceSerial,
    (child) => {
      session.installProcess = child;
    },
    () => session.cancellationRequested,
    "[install]",
    output
  );
}

async function runInstallScriptForInsightsTraceSession(
  session: InsightsTraceSession,
  installScriptPath: string,
  output: vscode.OutputChannel
): Promise<void> {
  await runInstallScript(
    installScriptPath,
    session.deviceSerial,
    (child) => {
      session.installProcess = child;
    },
    () => session.cancellationRequested,
    "[trace-install]",
    output
  );
}

async function runAdbLogcatForDeviceSession(
  session: DeviceInstallLogcatSession,
  output: vscode.OutputChannel
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      session.adbPath,
      buildAdbArgs(["logcat"], session.deviceSerial),
      {
        cwd: path.dirname(session.projectPath),
        windowsHide: true
      }
    );
    session.logcatProcess = child;

    attachProcessOutput(child, "[logcat]", output);

    child.once("error", (error) => {
      session.logcatProcess = undefined;
      reject(error);
    });

    child.once("close", (code) => {
      session.logcatProcess = undefined;

      if (session.cancellationRequested || code === 0) {
        resolve();
        return;
      }

      reject(
        new Error(`adb logcat exited with code ${code ?? "unknown"}.`)
      );
    });
  });
}

function attachProcessOutput(
  child: ChildProcessWithoutNullStreams,
  prefix: string,
  output: vscode.OutputChannel
): void {
  pipeProcessStream(child.stdout, prefix, output);
  pipeProcessStream(child.stderr, `${prefix}[stderr]`, output);
}

function pipeProcessStream(
  stream: NodeJS.ReadableStream,
  prefix: string,
  output: vscode.OutputChannel
): void {
  let buffer = "";

  stream.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.length > 0) {
        output.appendLine(`${prefix} ${line}`);
      }
    }
  });

  stream.on("end", () => {
    if (buffer.length > 0) {
      output.appendLine(`${prefix} ${buffer}`);
      buffer = "";
    }
  });
}

function waitForAdbDevice(adbPath: string, deviceSerial?: string): void {
  execFileSync(adbPath, buildAdbArgs(["wait-for-device"], deviceSerial), {
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true
  });
}

function clearAdbLogcat(
  adbPath: string,
  output: vscode.OutputChannel,
  deviceSerial?: string
): void {
  try {
    execFileSync(adbPath, buildAdbArgs(["logcat", "-c"], deviceSerial), {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[device] Failed to clear adb logcat: ${message}`);
  }
}

function launchAndroidApp(
  adbPath: string,
  packageName: string,
  output: vscode.OutputChannel,
  deviceSerial?: string
): void {
  output.appendLine(
    `[device] Launching ${packageName}${deviceSerial ? ` on ${deviceSerial}` : ""}.`
  );
  execFileSync(
    adbPath,
    buildAdbArgs([
      "shell",
      "monkey",
      "-p",
      packageName,
      "-c",
      "android.intent.category.LAUNCHER",
      "1"
    ], deviceSerial),
    {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    }
  );
}

function forceStopAndroidPackage(
  adbPath: string,
  packageName: string,
  output: vscode.OutputChannel,
  deviceSerial?: string
): void {
  execFileSync(
    adbPath,
    buildAdbArgs(["shell", "am", "force-stop", packageName], deviceSerial),
    {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    }
  );
  output.appendLine(
    `[device] Force-stopped ${packageName}${deviceSerial ? ` on ${deviceSerial}` : ""}.`
  );
}

function startUnrealTraceServer(
  traceServerPath: string,
  output: vscode.OutputChannel
): void {
  output.appendLine(
    `[trace] Starting ${getUnrealTraceServerLabel()} on store port ${UNREAL_TRACE_STORE_PORT} and recorder port ${UNREAL_TRACE_RECORDER_PORT}.`
  );

  try {
    execFileSync(
      traceServerPath,
      [
        "fork",
        "--sponsor-mode",
        "0",
        "--port",
        String(UNREAL_TRACE_STORE_PORT),
        "--recport",
        String(UNREAL_TRACE_RECORDER_PORT)
      ],
      {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(
      `[trace] ${getUnrealTraceServerLabel()} fork reported: ${message}`
    );
  }
}

function launchDetachedExecutable(
  executablePath: string,
  args: string[],
  output: vscode.OutputChannel,
  label: string
): void {
  output.appendLine(`[trace] Launching ${label}: ${executablePath}`);

  if (IS_WINDOWS) {
    const startProcessCommand = [
      "Start-Process",
      "-FilePath",
      psQuote(executablePath),
      ...(args.length > 0
        ? ["-ArgumentList", args.map((arg) => psQuote(arg)).join(", ")]
        : [])
    ].join(" ");

    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        startProcessCommand
      ],
      {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true
      }
    );
    return;
  }

  if (IS_MACOS) {
    const appBundlePath = resolveMacAppBundlePathFromExecutable(executablePath);
    if (appBundlePath) {
      output.appendLine(`[trace] Launching ${label} app bundle: ${appBundlePath}`);
      const openArgs = args.length > 0
        ? ["-n", appBundlePath, "--args", ...args]
        : [appBundlePath];
      const child = spawn("/usr/bin/open", openArgs, {
        detached: true,
        stdio: "ignore"
      });
      child.unref();
      activateMacAppBundle(appBundlePath, output, label);
      return;
    }
  }

  const child = spawn(executablePath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
}

function activateMacAppBundle(
  appBundlePath: string,
  output: vscode.OutputChannel,
  label: string
): void {
  try {
    execFileSync(
      "osascript",
      [
        "-e",
        `tell application ${JSON.stringify(appBundlePath)} to activate`
      ],
      {
        encoding: "utf8",
        timeout: 15000
      }
    );
    output.appendLine(`[trace] Activated ${label} app bundle.`);
  } catch (error) {
    output.appendLine(
      `[trace] Failed to activate ${label} app bundle: ${formatProcessError(error)}`
    );
  }
}

function resolveMacAppBundlePathFromExecutable(
  executablePath: string
): string | undefined {
  if (!IS_MACOS) {
    return undefined;
  }

  const normalizedPath = path.normalize(executablePath);
  const bundleMarker = ".app/Contents/MacOS/";
  const markerIndex = normalizedPath.indexOf(bundleMarker);
  if (markerIndex >= 0) {
    const appBundlePath = normalizedPath.slice(
      0,
      markerIndex + ".app".length
    );
    return fs.existsSync(appBundlePath) ? appBundlePath : undefined;
  }

  const siblingAppBundlePath = `${normalizedPath}.app`;
  return fs.existsSync(siblingAppBundlePath) ? siblingAppBundlePath : undefined;
}

function configureAdbReverse(
  adbPath: string,
  deviceSerial: string,
  output: vscode.OutputChannel
): void {
  output.appendLine(
    `[trace] Configuring adb reverse for device ${deviceSerial} on tcp:${UNREAL_TRACE_RECORDER_PORT}.`
  );
  execFileSync(
    adbPath,
    buildAdbArgs(["reverse", "--remove-all"], deviceSerial),
    {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    }
  );
  execFileSync(
    adbPath,
    buildAdbArgs(
      [
        "reverse",
        `tcp:${UNREAL_TRACE_RECORDER_PORT}`,
        `tcp:${UNREAL_TRACE_RECORDER_PORT}`
      ],
      deviceSerial
    ),
    {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    }
  );
  const reverseList = execFileSync(
    adbPath,
    buildAdbArgs(["reverse", "--list"], deviceSerial),
    {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    }
  ).trim();
  if (reverseList) {
    output.appendLine(`[trace] adb reverse list: ${reverseList}`);
  }
}

function pushAndroidInsightsCommandLine(
  adbPath: string,
  deviceSerial: string,
  commandLinePath: string,
  traceArguments: string,
  output: vscode.OutputChannel
): void {
  const commandLineDirectory = path.posix.dirname(commandLinePath);
  output.appendLine(`[trace] Writing UECommandLine.txt to ${commandLinePath}`);
  const tempDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "pico-ue-helper-trace-")
  );
  const tempFilePath = path.join(tempDirectory, "UECommandLine.txt");

  try {
    fs.writeFileSync(tempFilePath, traceArguments, "utf8");

    execFileSync(
      adbPath,
      buildAdbArgs(["shell", "mkdir", "-p", commandLineDirectory], deviceSerial),
      {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true
      }
    );

    execFileSync(
      adbPath,
      buildAdbArgs(["push", tempFilePath, commandLinePath], deviceSerial),
      {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true
      }
    );
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

function waitUntilInsightsTraceSessionCancelled(
  session: InsightsTraceSession
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!session.cancellationRequested) {
        return;
      }

      clearInterval(timer);
      resolve();
    }, 250);
  });
}

async function cancelDeviceInstallLogcatSession(
  output: vscode.OutputChannel,
  showNoActiveMessage = true
): Promise<boolean> {
  const session = activeDeviceInstallLogcatSession;
  if (!session) {
    if (showNoActiveMessage) {
      showAutoDismissInfoMessage(
        "No APK install and adb logcat session is currently running."
      );
    }
    return false;
  }

  if (session.cancellationRequested) {
    return false;
  }

  session.cancellationRequested = true;
  output.appendLine(`[device] Cancelling ${session.label}.`);

  if (session.installProcess && !session.installProcess.killed) {
    session.installProcess.kill();
  }

  if (session.logcatProcess && !session.logcatProcess.killed) {
    session.logcatProcess.kill();
  }

  try {
    forceStopAndroidPackage(
      session.adbPath,
      session.packageName,
      output,
      session.deviceSerial
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(
      `[device] Failed to force-stop ${session.packageName}: ${message}`
    );
  }

  return true;
}

async function cancelInsightsTraceSession(
  output: vscode.OutputChannel,
  showNoActiveMessage = true
): Promise<boolean> {
  const session = activeInsightsTraceSession;
  if (!session) {
    if (showNoActiveMessage) {
      showAutoDismissInfoMessage(
        "No Unreal Insights trace session is currently running."
      );
    }
    return false;
  }

  if (session.cancellationRequested) {
    return false;
  }

  session.cancellationRequested = true;
  output.appendLine(`[trace] Cancelling ${session.label}.`);

  if (session.installProcess && !session.installProcess.killed) {
    session.installProcess.kill();
  }

  try {
    forceStopAndroidPackage(
      session.adbPath,
      session.packageName,
      output,
      session.deviceSerial
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(
      `[trace] Failed to force-stop ${session.packageName}: ${message}`
    );
  }

  return true;
}

function toTaskEnvironment(
  env: NodeJS.ProcessEnv
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }

  return result;
}

async function runManagedOperation(
  options: ManagedOperationOptions,
  output: vscode.OutputChannel
): Promise<ManagedOperationResult | undefined> {
  if (activeManagedOperation) {
    await notifyManagedOperationAlreadyRunning(activeManagedOperation, output);
    return undefined;
  }

  const task = createManagedOperationTask(options);
  output.appendLine(`[task] Starting ${options.label}.`);

  let execution: vscode.TaskExecution;
  try {
    execution = await vscode.tasks.executeTask(task);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[task] Failed to start ${options.label}: ${message}`);
    showPersistentErrorMessage(`Failed to start ${options.label}: ${message}`);
    return undefined;
  }

  const operation = createManagedOperation(options, execution);
  activeManagedOperation = operation;

  let cancellationDisposable: vscode.Disposable | undefined;
  try {
    return await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: options.progressTitle,
        cancellable: true
      },
      async (progress, token) => {
        progress.report({
          message: "Task is running. Use this notification or the status bar button to cancel it."
        });

        cancellationDisposable = token.onCancellationRequested(() => {
          void cancelManagedOperation(operation.kind, output, false);
        });

        return operation.completion;
      }
    );
  } finally {
    cancellationDisposable?.dispose();
  }
}

function createManagedOperationTask(
  options: ManagedOperationOptions
): vscode.Task {
  const task = new vscode.Task(
    { type: MANAGED_TASK_TYPE, operation: options.kind },
    vscode.TaskScope.Workspace,
    options.terminalName,
    MANAGED_TASK_SOURCE,
    options.execution,
    []
  );

  task.presentationOptions = {
    reveal: vscode.TaskRevealKind.Always,
    focus: true,
    panel: vscode.TaskPanelKind.Dedicated,
    clear: true,
    showReuseMessage: false,
    close: false
  };

  return task;
}

function createManagedOperation(
  options: ManagedOperationOptions,
  execution: vscode.TaskExecution
): ManagedOperation {
  let resolveCompletion: (result: ManagedOperationResult) => void = () => {};
  const completion = new Promise<ManagedOperationResult>((resolve) => {
    resolveCompletion = resolve;
  });

  const progressStatusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  progressStatusBarItem.text = `$(sync~spin) ${options.label}`;
  progressStatusBarItem.tooltip = `${options.label} is running`;
  progressStatusBarItem.command = {
    command: "picoUeHelper.queryManagedOperation",
    title: "Query Current Task Progress"
  };
  progressStatusBarItem.show();

  const cancelStatusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    99
  );
  cancelStatusBarItem.text = `$(stop-circle) Cancel ${options.label}`;
  cancelStatusBarItem.tooltip = `Cancel ${options.label}`;
  cancelStatusBarItem.command = {
    command: "picoUeHelper.cancelManagedOperation",
    title: "Cancel Current Task",
    arguments: [options.kind]
  };
  cancelStatusBarItem.show();

  return {
    kind: options.kind,
    label: options.label,
    execution,
    cancellationRequested: false,
    finished: false,
    progressStatusBarItem,
    cancelStatusBarItem,
    completion,
    resolveCompletion
  };
}

function finishManagedOperation(
  operation: ManagedOperation,
  state: ManagedOperationState,
  exitCode: number | undefined,
  output: vscode.OutputChannel
): void {
  if (operation.finished) {
    return;
  }

  operation.finished = true;
  operation.progressStatusBarItem.dispose();
  operation.cancelStatusBarItem.dispose();

  if (activeManagedOperation?.execution === operation.execution) {
    activeManagedOperation = undefined;
  }

  output.appendLine(
    `[task] ${operation.label} finished with state=${state}${
      typeof exitCode === "number" ? `, exitCode=${exitCode}` : ""
    }`
  );

  operation.resolveCompletion({
    kind: operation.kind,
    state,
    exitCode
  });
}

async function notifyManagedOperationAlreadyRunning(
  operation: ManagedOperation,
  output: vscode.OutputChannel
): Promise<void> {
  const cancelAction = "Cancel Current Task";
  const showOutputAction = "Show Output";
  const action = await showActionableWarningMessage(
    `${operation.label} is already running. Wait for it to finish, or cancel the current task first.`,
    cancelAction,
    showOutputAction
  );

  if (action === cancelAction) {
    await cancelManagedOperation(operation.kind, output, false);
    return;
  }

  if (action === showOutputAction) {
    output.show(true);
  }
}

async function cancelManagedOperation(
  kind: ManagedOperationKind | undefined,
  output: vscode.OutputChannel,
  showNoActiveMessage = true
): Promise<boolean> {
  const operation = activeManagedOperation;
  if (!operation) {
    if (showNoActiveMessage) {
      showAutoDismissInfoMessage("No managed task is currently running.");
    }
    return false;
  }

  if (kind && operation.kind !== kind) {
    if (showNoActiveMessage) {
      showAutoDismissInfoMessage("The target task is not currently running.");
    }
    return false;
  }

  if (operation.cancellationRequested) {
    if (showNoActiveMessage) {
      showAutoDismissInfoMessage(`${operation.label} is already being cancelled. Please wait.`);
    }
    return false;
  }

  operation.cancellationRequested = true;
  output.appendLine(`[task] Cancelling ${operation.label}.`);
  operation.execution.terminate();
  return true;
}

async function queryManagedOperation(
  output: vscode.OutputChannel
): Promise<boolean> {
  const operation = activeManagedOperation;
  if (!operation) {
    showAutoDismissInfoMessage("No manageable task is currently running.");
    return false;
  }

  const statusText = operation.cancellationRequested ? "cancelling" : "running";
  output.appendLine(`[task] Query status: ${operation.label} (${statusText}).`);

  const showOutputAction = "Show Output";
  const cancelAction = "Cancel Current Task";
  const action = await showActionableInfoMessage(
    `${operation.label} is currently ${statusText}. You can view live output in the terminal or cancel the task.`,
    showOutputAction,
    cancelAction
  );

  if (action === showOutputAction) {
    output.show(true);
    return true;
  }

  if (action === cancelAction) {
    await cancelManagedOperation(operation.kind, output, false);
    return true;
  }

  return true;
}

function showManagedOperationResult(
  result: ManagedOperationResult,
  successMessage: string,
  cancelledMessage: string,
  failurePrefix: string
): void {
  if (result.state === "completed") {
    showAutoDismissSuccessMessage(successMessage);
    return;
  }

  if (result.state === "cancelled") {
    showPersistentWarningMessage(cancelledMessage);
    return;
  }

  const exitCodeText =
    typeof result.exitCode === "number" ? ` (exit code ${result.exitCode})` : "";
  showPersistentErrorMessage(`${failurePrefix}${exitCodeText}. Check the terminal output.`);
}

function showPersistentWarningMessage(message: string): void {
  void vscode.window.showWarningMessage(message);
}

function showPersistentErrorMessage(message: string): void {
  void vscode.window.showErrorMessage(message);
}

function showActionableInfoMessage<T extends string>(
  message: string,
  ...actions: T[]
): Thenable<T | undefined> {
  return vscode.window.showInformationMessage(message, ...actions);
}

function showActionableWarningMessage<T extends string>(
  message: string,
  ...actions: T[]
): Thenable<T | undefined> {
  return vscode.window.showWarningMessage(message, ...actions);
}

function showActionableErrorMessage<T extends string>(
  message: string,
  ...actions: T[]
): Thenable<T | undefined> {
  return vscode.window.showErrorMessage(message, ...actions);
}

function showAutoDismissSuccessMessage(message: string): void {
  showTimedToast(message);
}

function showAutoDismissInfoMessage(message: string): void {
  showTimedToast(message);
}

// Notification policy for this extension:
// 1. Welcome message with buttons stays visible until the user interacts.
// 2. Warning and error messages stay visible.
// 3. Long-running operations use progress notifications.
// 4. Plain informational/success notifications auto-hide after 3 seconds.
// VS Code does not provide a timeout-based info notification API, so a
// non-cancellable notification progress is used as the timed toast host.
function showTimedToast(message: string): void {
  void vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: message,
      cancellable: false
    },
    async () => {
      await delay(AUTO_DISMISS_MESSAGE_MS);
    }
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function logBuildMode(
  output: vscode.OutputChannel,
  mode: "full-build" | "live-coding-manual" | "android-build",
  projectPath: string
): void {
  output.appendLine(`[build-mode] ${mode} | ${projectPath}`);
}

function getTerminalNameForBuildMode(
  mode: "full-build" | "live-coding-manual" | "android-build"
): string {
  switch (mode) {
    case "full-build":
      return "UE Build Editor (Full Build)";
    case "live-coding-manual":
      return "UE Trigger Live Coding";
    case "android-build":
      return "UE Build Android";
  }
}

function showLiveCodingTerminalNotice(projectPath: string): void {
  const terminal = vscode.window.createTerminal({
    name: getTerminalNameForBuildMode("live-coding-manual")
  });

  terminal.show(true);
  terminal.sendText(
    `Write-Host ${psQuote(`[PICO UE Helper] live-coding-manual | ${projectPath}`)}`,
    true
  );
  terminal.sendText(
    `Write-Host ${psQuote("[PICO UE Helper] Live Coding trigger has been sent to Unreal Editor. Check the editor log/output for patch build details.")}`,
    true
  );
}

function detectRunningEditorState(
  projectPath: string,
  output: vscode.OutputChannel
): RunningEditorState | undefined {
  return getEditorProcessSnapshot(projectPath, output).projectMatch;
}

function getEditorProcessSnapshot(
  projectPath: string,
  output: vscode.OutputChannel
): EditorProcessSnapshot {
  if (IS_WINDOWS) {
    return getWindowsEditorProcessSnapshot(projectPath, output);
  }

  if (IS_MACOS) {
    return getMacEditorProcessSnapshot(projectPath, output);
  }

  return { processIds: [] };
}

function getWindowsEditorProcessSnapshot(
  projectPath: string,
  output: vscode.OutputChannel
): EditorProcessSnapshot {
  if (!IS_WINDOWS) {
    return { processIds: [] };
  }

  try {
    const result = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildEditorSnapshotPowerShellScript(projectPath)
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000
      }
    ).trim();

    if (!result) {
      output.appendLine("[open] No Unreal Editor process is currently running.");
      return { processIds: [] };
    }

    const parsed = JSON.parse(result) as Partial<{
      processIds: number[];
      matchingProjectProcessId: number | null;
    }>;
    const processIds = Array.isArray(parsed.processIds)
      ? parsed.processIds.filter((processId): processId is number => typeof processId === "number")
      : [];

    const projectMatch =
      typeof parsed.matchingProjectProcessId === "number"
        ? {
            processId: parsed.matchingProjectProcessId,
            matchedBy: "project" as const
          }
        : undefined;

    if (projectMatch) {
      output.appendLine(
        `[open] Detected Unreal Editor process ${projectMatch.processId} by exact project match.`
      );
    }

    return {
      processIds,
      projectMatch
    };
  } catch (error) {
    output.appendLine(`[open] Failed to detect Unreal Editor process: ${formatProcessError(error)}`);
    return { processIds: [] };
  }
}

function getMacEditorProcessSnapshot(
  projectPath: string,
  output: vscode.OutputChannel
): EditorProcessSnapshot {
  if (!IS_MACOS) {
    return { processIds: [] };
  }

  try {
    const result = execFileSync("ps", ["-ax", "-o", "pid=,command="], {
      encoding: "utf8",
      timeout: 10000
    });
    const normalizedProjectPath = normalizeProcessMatchValue(projectPath);
    const processIds: number[] = [];
    let projectMatch: RunningEditorState | undefined;

    for (const line of result.split(/\r?\n/)) {
      const match = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!match) {
        continue;
      }

      const processId = Number(match[1]);
      const commandLine = match[2];
      if (!Number.isFinite(processId) || !commandLine) {
        continue;
      }

      if (!/\bUnrealEditor(?:\.app|\.exe)?\b/i.test(commandLine)) {
        continue;
      }

      processIds.push(processId);

      if (!projectMatch) {
        const normalizedCommandLine = normalizeProcessMatchValue(commandLine);
        if (normalizedCommandLine.includes(normalizedProjectPath)) {
          projectMatch = {
            processId,
            matchedBy: "project"
          };
        }
      }
    }

    if (projectMatch) {
      output.appendLine(
        `[open] Detected Unreal Editor process ${projectMatch.processId} by exact project match.`
      );
    }

    return {
      processIds,
      projectMatch
    };
  } catch (error) {
    output.appendLine(`[open] Failed to inspect macOS processes: ${formatProcessError(error)}`);
    return { processIds: [] };
  }
}

function buildEditorSnapshotPowerShellScript(projectPath: string): string {
  const normalizedProjectPath = path.normalize(projectPath);

  return `
$projectPath = ${psQuote(normalizedProjectPath)}
$normalizedProjectPath = [System.IO.Path]::GetFullPath($projectPath).ToLowerInvariant().Replace('/', '\\')
$processes = Get-CimInstance Win32_Process -Filter "Name = 'UnrealEditor.exe'" | Where-Object {
  $_.ProcessId -ne $null
}

$matchingProcess = $processes | Where-Object {
  if (-not $_.CommandLine) { return $false }
  $normalizedCommandLine = $_.CommandLine.ToLowerInvariant().Replace('/', '\\')
  return $normalizedCommandLine.Contains($normalizedProjectPath)
} | Select-Object -First 1

@{
  processIds = @($processes | ForEach-Object { [int]$_.ProcessId })
  matchingProjectProcessId = if ($null -ne $matchingProcess) { [int]$matchingProcess.ProcessId } else { $null }
} | ConvertTo-Json -Compress
`.trim();
}

function normalizeProcessMatchValue(value: string): string {
  return value.toLowerCase().replace(/\\/g, "/").replace(/\/+/g, "/");
}

async function tryOpenProjectViaShell(
  projectPath: string,
  output: vscode.OutputChannel
): Promise<boolean> {
  if (!IS_WINDOWS) {
    return false;
  }

  try {
    const opened = await vscode.env.openExternal(vscode.Uri.file(projectPath));
    if (!opened) {
      output.appendLine("[open] Shell open returned false for .uproject.");
      return false;
    }

    output.appendLine(`[open] Shell open dispatched for project: ${projectPath}`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[open] Shell open failed for project: ${message}`);
    return false;
  }
}

function tryOpenProjectViaMacOpen(
  projectPath: string,
  output: vscode.OutputChannel
): boolean {
  if (!IS_MACOS) {
    return false;
  }

  try {
    execFileSync("/usr/bin/open", [projectPath], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    });

    output.appendLine(`[open] macOS shell open dispatched for project: ${projectPath}`);
    return true;
  } catch (error) {
    output.appendLine(`[open] macOS shell open failed for project: ${formatProcessError(error)}`);
    return false;
  }
}

function buildLiveCodingPowerShellScript(
  projectPath: string,
  runningEditor: RunningEditorState
): string {
  const projectFileName = path.basename(projectPath);

  return `
$projectFileName = ${psQuote(projectFileName)}
$processId = ${runningEditor.processId}
$editorProcess = Get-Process -Id $processId -ErrorAction Stop

if ($editorProcess.MainWindowHandle -eq 0) {
  throw "The target Unreal Editor process does not have an available main window handle."
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class User32 {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@

[void][User32]::SetForegroundWindow($editorProcess.MainWindowHandle)
$foregroundMatched = $false
for ($attempt = 0; $attempt -lt 10; $attempt++) {
  if ([User32]::GetForegroundWindow() -eq $editorProcess.MainWindowHandle) {
    $foregroundMatched = $true
    break
  }

  Start-Sleep -Milliseconds 100
}

if (-not $foregroundMatched) {
  throw "The target Unreal Editor window could not be brought to the foreground. Live Coding shortcut dispatch was cancelled."
}

[User32]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
[User32]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
[User32]::keybd_event(0x7A, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 100
[User32]::keybd_event(0x7A, 0, 2, [UIntPtr]::Zero)
[User32]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
[User32]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
Write-Output "Live Coding trigger sent to Unreal Editor process $($editorProcess.Id) for $projectFileName."
`.trim();
}

function formatProcessError(error: unknown): string {
  if (error instanceof Error) {
    const stdout = "stdout" in error && typeof (error as { stdout?: unknown }).stdout === "string"
      ? String((error as { stdout?: unknown }).stdout).trim()
      : "";
    const stderr = "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
      ? String((error as { stderr?: unknown }).stderr).trim()
      : "";

    return [error.message.trim(), stdout, stderr]
      .filter((part) => part.length > 0)
      .join(" | ");
  }

  return String(error);
}

function resolveSetupAndroidBatPath(
  projectPath: string,
  output: vscode.OutputChannel
): string | undefined {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const configuredPath = String(config.get("setupAndroidBatPath", "")).trim();
  if (configuredPath) {
    output.appendLine(`[android] Using configured ${getSetupAndroidLabel()}: ${configuredPath}`);
    return configuredPath;
  }

  const engineRoot = resolveEngineRoot(projectPath, output);
  if (!engineRoot) {
    return undefined;
  }

  return path.join(engineRoot, getSetupAndroidRelativePath());
}

async function findBestMatchingUproject(
  resourcePath: string,
  output: vscode.OutputChannel
): Promise<string | undefined> {
  const directMatch = findNearestUprojectByWalkingParents(resourcePath, output);
  if (directMatch) {
    return directMatch;
  }

  const workspaceMatches = await findWorkspaceUprojectCandidates(resourcePath, output);
  if (workspaceMatches.length === 0) {
    return undefined;
  }

  const bestMatch = workspaceMatches
    .slice()
    .sort(
      (left, right) =>
        scoreUprojectCandidate(resourcePath, left) - scoreUprojectCandidate(resourcePath, right)
    )[0];

  output.appendLine(`[project] Fallback matched workspace .uproject: ${bestMatch}`);
  return bestMatch;
}

function findNearestUprojectByWalkingParents(
  resourcePath: string,
  output: vscode.OutputChannel
): string | undefined {
  const startDirectory = getSearchStartDirectory(resourcePath);
  let currentDirectory = startDirectory;

  while (true) {
    const matches = findUprojectFilesInDirectory(currentDirectory);
    if (matches.length === 1) {
      output.appendLine(`[project] Found parent .uproject: ${matches[0]}`);
      return matches[0];
    }

    if (matches.length > 1) {
      const bestMatch = pickPreferredUproject(resourcePath, matches);
      output.appendLine(
        `[project] Found multiple parent .uproject files, picked nearest name match: ${bestMatch}`
      );
      return bestMatch;
    }

    const parentDirectory = path.dirname(currentDirectory);
    if (parentDirectory === currentDirectory) {
      break;
    }

    currentDirectory = parentDirectory;
  }

  output.appendLine("[project] No parent .uproject found while walking up directories.");
  return undefined;
}

async function findWorkspaceUprojectCandidates(
  resourcePath: string,
  output: vscode.OutputChannel
): Promise<string[]> {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(resourcePath));
  const searchRoot =
    workspaceFolder?.uri.fsPath ??
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  if (!searchRoot) {
    output.appendLine("[project] No workspace folder available for .uproject fallback search.");
    return [];
  }

  const relativePattern = new vscode.RelativePattern(searchRoot, "**/*.uproject");
  const matches = await vscode.workspace.findFiles(relativePattern, "**/node_modules/**");
  output.appendLine(
    `[project] Workspace fallback search under ${searchRoot} found ${matches.length} .uproject file(s).`
  );

  return matches.map((match) => match.fsPath);
}

function getSearchStartDirectory(resourcePath: string): string {
  const stat = fs.statSync(resourcePath);
  return stat.isDirectory() ? resourcePath : path.dirname(resourcePath);
}

function findUprojectFilesInDirectory(directoryPath: string): string[] {
  return fs
    .readdirSync(directoryPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".uproject")
    .map((entry) => path.join(directoryPath, entry.name))
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
}

function pickPreferredUproject(resourcePath: string, candidates: string[]): string {
  return candidates
    .slice()
    .sort(
      (left, right) =>
        scoreUprojectCandidate(resourcePath, left) - scoreUprojectCandidate(resourcePath, right)
    )[0];
}

function scoreUprojectCandidate(resourcePath: string, projectPath: string): number {
  const resourceDirectory = getSearchStartDirectory(resourcePath).toLowerCase();
  const projectDirectory = path.dirname(projectPath).toLowerCase();
  const resourceBaseName = path.basename(resourcePath, path.extname(resourcePath)).toLowerCase();
  const projectBaseName = path.basename(projectPath, ".uproject").toLowerCase();

  let score = calculateDirectoryDistance(resourceDirectory, projectDirectory) * 100;
  if (resourceBaseName !== projectBaseName) {
    score += levenshteinDistance(resourceBaseName, projectBaseName);
  }

  return score;
}

function calculateDirectoryDistance(leftPath: string, rightPath: string): number {
  const leftParts = leftPath.split(path.sep).filter(Boolean);
  const rightParts = rightPath.split(path.sep).filter(Boolean);
  let sharedLength = 0;

  while (
    sharedLength < leftParts.length &&
    sharedLength < rightParts.length &&
    leftParts[sharedLength] === rightParts[sharedLength]
  ) {
    sharedLength += 1;
  }

  return leftParts.length + rightParts.length - sharedLength * 2;
}

function levenshteinDistance(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  if (left.length === 0) {
    return right.length;
  }

  if (right.length === 0) {
    return left.length;
  }

  const previousRow = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    let diagonalValue = previousRow[0];
    previousRow[0] = leftIndex + 1;

    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      const savedValue = previousRow[rightIndex + 1];
      const substitutionCost = left[leftIndex] === right[rightIndex] ? 0 : 1;

      previousRow[rightIndex + 1] = Math.min(
        previousRow[rightIndex + 1] + 1,
        previousRow[rightIndex] + 1,
        diagonalValue + substitutionCost
      );

      diagonalValue = savedValue;
    }
  }

  return previousRow[right.length];
}

const UNREAL_MCP_SERVER_NAME = "unreal-mcp";
const UNREAL_MCP_DEFAULT_PORT = 8000;
const UNREAL_MCP_DEFAULT_PATH = "/mcp";
const UNREAL_MCP_INI_SECTION =
  "[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]";

type McpServerConfig = {
  type: string;
  url?: string;
  command?: string;
  args?: string[];
};

type UnrealMcpSettings = {
  serverUrlPath: string;
  serverPortNumber: number;
  bAutoStartServer: boolean;
  bEnableToolSearch: boolean;
};

function parseUnrealIniSection(
  iniContent: string,
  sectionHeader: string
): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = iniContent.split(/\r?\n/);
  let inTargetSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inTargetSection = trimmed === sectionHeader;
      continue;
    }

    if (!inTargetSection) {
      continue;
    }

    if (!trimmed || trimmed.startsWith(";")) {
      continue;
    }

    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex < 0) {
      continue;
    }

    const key = trimmed.slice(0, equalsIndex).trim();
    const value = trimmed.slice(equalsIndex + 1).trim();
    result[key] = value;
  }

  return result;
}

function readUnrealMcpSettingsFromProject(
  projectPath: string,
  output: vscode.OutputChannel
): UnrealMcpSettings | undefined {
  const projectDir = path.dirname(projectPath);
  const iniPath = getUnrealMcpSettingsIniPath(projectDir);

  if (!fs.existsSync(iniPath)) {
    output.appendLine(`[mcp] UE settings ini not found: ${iniPath}`);
    return undefined;
  }

  try {
    const iniContent = fs.readFileSync(iniPath, "utf8");
    const section = parseUnrealIniSection(iniContent, UNREAL_MCP_INI_SECTION);

    if (Object.keys(section).length === 0) {
      output.appendLine(
        `[mcp] Section ${UNREAL_MCP_INI_SECTION} not found in ${iniPath}`
      );
      return undefined;
    }

    const settings: UnrealMcpSettings = {
      serverUrlPath: section.ServerUrlPath ?? UNREAL_MCP_DEFAULT_PATH,
      serverPortNumber: section.ServerPortNumber
        ? parseInt(section.ServerPortNumber, 10)
        : UNREAL_MCP_DEFAULT_PORT,
      bAutoStartServer: section.bAutoStartServer === "True",
      bEnableToolSearch: section.bEnableToolSearch === "True"
    };

    if (Number.isNaN(settings.serverPortNumber)) {
      settings.serverPortNumber = UNREAL_MCP_DEFAULT_PORT;
    }

    if (!settings.serverUrlPath.startsWith("/")) {
      settings.serverUrlPath = `/${settings.serverUrlPath}`;
    }

    output.appendLine(
      `[mcp] Read UE MCP settings: port=${settings.serverPortNumber}, path=${settings.serverUrlPath}`
    );
    return settings;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[mcp] Failed to read UE MCP settings: ${message}`);
    return undefined;
  }
}

function getUnrealMcpSettingsIniPath(projectDir: string): string {
  return path.join(
    projectDir,
    "Saved",
    "Config",
    getUnrealEditorConfigDirName(),
    "EditorPerProjectUserSettings.ini"
  );
}

function getUnrealEditorConfigDirName(): string {
  if (IS_MACOS) {
    return "MacEditor";
  }

  if (IS_WINDOWS) {
    return "WindowsEditor";
  }

  return "LinuxEditor";
}

function buildUnrealMcpUrl(settings?: UnrealMcpSettings): string {
  const port = settings?.serverPortNumber ?? UNREAL_MCP_DEFAULT_PORT;
  const pathValue = settings?.serverUrlPath ?? UNREAL_MCP_DEFAULT_PATH;
  return `http://127.0.0.1:${port}${pathValue}`;
}

type TraeMcpConfig = {
  mcpServers: Record<string, { type: string; url?: string; command?: string; args?: string[]; headers?: Record<string, string> }>;
  servers?: Record<string, { type: string; url?: string; command?: string; args?: string[] }>;
};

async function writeTraeMcpConfig(serverName: string, serverUrl: string, output: vscode.OutputChannel): Promise<void> {
  const traeMcpConfigPath = getTraeMcpConfigPath();
  if (!traeMcpConfigPath) {
    output.appendLine("[mcp] Trae MCP config path unavailable, skipping global Trae config.");
    return;
  }

  try {
    const content = `{
  "mcpServers": {
    "${serverName}": {
      "url": "${serverUrl}"
    }
  }
}
`;

    const configDir = path.dirname(traeMcpConfigPath);
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
    }

    fs.writeFileSync(traeMcpConfigPath, content, "utf-8");
    output.appendLine(`[mcp] Written Trae MCP config: ${traeMcpConfigPath}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[mcp] Failed to write Trae MCP config: ${message}`);
    throw error;
  }
}

function getTraeMcpConfigPath(): string | undefined {
  if (IS_MACOS) {
    const homeDir = process.env.HOME?.trim();
    return homeDir
      ? path.join(homeDir, "Library", "Application Support", "Trae CN", "User", "mcp.json")
      : undefined;
  }

  if (IS_WINDOWS) {
    const appData = process.env.APPDATA?.trim();
    return appData
      ? path.join(appData, "Trae CN", "User", "mcp.json")
      : undefined;
  }

  const configHome = process.env.XDG_CONFIG_HOME?.trim();
  const homeDir = process.env.HOME?.trim();
  const baseDir = configHome || (homeDir ? path.join(homeDir, ".config") : undefined);
  return baseDir ? path.join(baseDir, "Trae CN", "User", "mcp.json") : undefined;
}

async function registerUnrealMcp(output: vscode.OutputChannel): Promise<void> {
  const uprojectFiles = await vscode.workspace.findFiles(
    "**/*.uproject",
    "**/node_modules/**"
  );
  let mcpSettings: UnrealMcpSettings | undefined;

  if (uprojectFiles.length > 0) {
    const projectPath = uprojectFiles[0].fsPath;
    mcpSettings = readUnrealMcpSettingsFromProject(projectPath, output);
  } else {
    output.appendLine("[mcp] No .uproject file found in workspace, using defaults.");
  }

  const serverUrl = buildUnrealMcpUrl(mcpSettings);

  try {
    await writeTraeMcpConfig(UNREAL_MCP_SERVER_NAME, serverUrl, output);

    const sourceInfo = mcpSettings
      ? ` (read from UE project: port ${mcpSettings.serverPortNumber}, path ${mcpSettings.serverUrlPath})`
      : " (using default settings)";
    showAutoDismissInfoMessage(
      `Registered or updated MCP client "${UNREAL_MCP_SERVER_NAME}" (${serverUrl})${sourceInfo}. Reloading the window to reconnect.`
    );
    output.appendLine("[mcp] Reloading window to reconnect MCP clients.");
    await vscode.commands.executeCommand("workbench.action.reloadWindow");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[mcp] Failed to register ${UNREAL_MCP_SERVER_NAME}: ${message}`);
    showPersistentErrorMessage(`Failed to register MCP client: ${message}`);
  }
}
