export type AuthType = "password" | "keyboardInteractive" | "privateKey";

export type KeyboardInteractivePrompt = {
  prompt: string;
  echo: boolean;
};

export type KeyboardInteractiveRequest = {
  requestId: string;
  attemptId?: string;
  host: string;
  port?: number;
  username: string;
  name: string;
  instructions: string;
  prompts: KeyboardInteractivePrompt[];
  source: "app" | "mcp";
  command?: string;
  hostKey?: { port: number; fingerprint: string; previousFingerprint?: string | null; expectedFingerprint?: string | null; unverified?: boolean };
};

export type PortForwardEntry = {
  forwardType: "local" | "remote";
  listenAddr: string;
  targetAddr: string;
};

export type ScriptLibraryItem = {
  id: string;
  name: string;
  content: string;
  description?: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
};

export type PortForwardRule = PortForwardEntry & {
  id: string;
  enabled: boolean;
  mcpManaged?: boolean;
};

export type ConnectionForm = {
  name?: string;
  host: string;
  port: number;
  sshUser: string;
  authType: AuthType;
  sshSecret: string;
  sshTotpEnabled?: boolean;
  sshTotpSeed?: string;
  privateKeySource: "file" | "paste" | "library";
  libraryKeyId?: string;
  privateKeyFile?: { path?: string; content: string };
  pastedPrivateKey: string;
  privateKeyPassphrase?: string;
  autoLoadFileManager: boolean;
  installStarSshHelper: boolean;
  enableX11Forwarding: boolean;
  x11Display: string;
  groups: string[];
  notes: string;
};

export type ConnectionPayload = {
  hostKeyConnectionId?: string;
  id?: string;
  name?: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password: string;
  totpSecret?: string;
  privateKey: string;
  privateKeyPassphrase?: string;
  autoLoadFileManager: boolean;
  installStarSshHelper: boolean;
  enableX11Forwarding: boolean;
  x11Display: string;
};

export type SaveConnectionRequest = ConnectionPayload & {
  groups: string[];
  notes?: string;
};

export type SavedConnection = ConnectionPayload & {
  hostKeyFingerprint?: string;
  hostKeyUnverified?: boolean;
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  group: string;
  extraGroups?: { group: string; order: number }[];
  defaultGroupOrder?: number;
  notes: string;
  order: number;
};

export type AiPolicy = {
  mode: "off" | "inspect" | "operate" | "full" | "custom";
  raw: boolean;
  /** Only present on legacy grants. */
  device?: boolean;
  serverResources?: boolean;
  autoApprove?: boolean;
  actions: string[];
  generation?: string;
};

export type AiConnectionIdRecord = {
  management?: AiPolicy;
  id: string;
  connectionId: string;
  group?: string; // missing = single server, "" = built-in default group
  label: string;
  enabled: boolean;
  createdAt: number;
};

export type RecentConnectionMeta = {
  id: string;
  lastConnectedAt: number;
};

export type ConnectionGroup = {
  name: string; // empty string = built-in default group
  label: string;
  connections: SavedConnection[];
};

export type TerminalEvent = { kind: "output"; data: string } | { kind: "closed" };

export type RemoteDataDirInfo = {
  configured: boolean;
  path: string;
  suggestedPath: string;
  pointerPath: string;
};

export type HelperSetup =
  | { status: "installing" | "checking-directory" | "ready" | "stopped" }
  | { status: "needs-directory"; info: RemoteDataDirInfo }
  | { status: "incompatible"; localSchemaVersion: number; remoteSchemaVersion: number }
  | { status: "failed"; message: string };

export type TerminalTab = {
  id: string;
  title: string;
  target: string;
  connection?: ConnectionPayload;
  connectionId?: string;
  terminalPanes: TerminalPane[];
  activeTerminalPaneId: string;
  helperSetup?: HelperSetup;
};

export type TerminalPane = {
  id: string;
  title: string;
  tmux?: { session: number; serverPid: number; clientPid?: number };
  focusRequest?: number;
  connection?: ConnectionPayload;
  path?: string;
  sessionId: string | null;
  output: import("./utils/terminalOutput").TerminalOutput;
  connecting: boolean;
  connectionError?: string;
  connectAttemptId?: string;
};

export type RemoteFileKind = "file" | "directory" | "symlink" | "other";

export type RemoteFileEntry = {
  name: string;
  path: string;
  kind: RemoteFileKind;
  size: number;
  permissions: string;
  modifiedAt?: number;
};

export type RemoteEditorAfterSave = (
  file: RemoteFileEntry,
) => void | Promise<void>;

export type RemoteFileList = {
  path: string;
  items: RemoteFileEntry[];
};

export type RemoteFilePosition = { path: string; lineNumber: number; column: number };

export type RemoteEditorOpenRequest = {
  id: number;
  file: RemoteFileEntry;
  afterSave?: RemoteEditorAfterSave;
  position?: RemoteFilePosition;
};

export type LocalFileEntry = {
  name: string;
  path: string;
  kind: RemoteFileKind;
  size: number;
  modifiedAt?: number;
};

export type LocalFileList = {
  path: string;
  parentPath?: string;
  items: LocalFileEntry[];
};

export type RemoteFileTextProbe = {
  isText: boolean;
  reason?: string;
};

export type RemoteFileTextContent = RemoteFileTextProbe & {
  content: string;
};

export type FileTransferProgress = {
  taskId: string;
  transferredBytes: number;
  totalBytes: number;
  phase?: "scanning" | "transferring";
};

export type OsClipboardDownloadEvent = {
  taskId: string;
  name: string;
  sourcePath: string;
  status: "started" | "completed" | "failed" | string;
  error?: string | null;
};

export type FileTransferTaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type FileTransferTask = {
  id: string;
  direction: "upload" | "download";
  name: string;
  kind: RemoteFileKind;
  sourcePath: string;
  targetPath: string;
  transferredBytes: number;
  totalBytes: number;
  status: FileTransferTaskStatus;
  phase?: "scanning" | "transferring";
  error?: string;
  retry?: () => void;
  createdAt: number;
};

export type FileTransferTaskDraft = Omit<
  FileTransferTask,
  "id" | "transferredBytes" | "totalBytes" | "status" | "createdAt"
> & {
  totalBytes?: number;
  status?: FileTransferTaskStatus;
};

export type LocalUploadWalkEntry = {
  path: string;
  relativePath: string;
  name: string;
  size: number;
};

export type TmuxSessionInfo = {
  id: number;
  serverPid: number;
  name: string;
  clientPids: number[];
  windows: TmuxWindowInfo[];
};

export type TmuxSnapshot = {
  installed: boolean;
  sessions: TmuxSessionInfo[];
};

export type TmuxWindowInfo = {
  id: number;
  index: number;
  name: string;
  active: boolean;
  command: string;
};

export type CronStatus = {
  installed: boolean;
  currentUser: string;
  isRoot: boolean;
  daemon: boolean;
};

export type CronEntry = {
  line: number;
  raw: string;
  disabled: boolean;
  kind: "job" | "env" | "other";
  schedule?: string;
  user?: string;
  command?: string;
};

export type CronUserCrontab = {
  user: string;
  content: string;
  entries: CronEntry[];
};

export type CronSystemFile = {
  path: string;
  content: string;
  entries: CronEntry[];
};

export type CronPeriodicScript = {
  dir: string;
  name: string;
};

export type CronOverview = {
  crontabs: CronUserCrontab[];
  files: CronSystemFile[];
  periodic: CronPeriodicScript[];
};

export type InstallHelperResult = {
  remotePath: string;
  platform: string;
  version: string;
  installed: boolean;
  systemInfo: RemoteSystemInfo;
};

export type RemoteSystemInfo = {
  name: string;
  version: string;
  schemaVersion?: number;
  goos: string;
  goarch: string;
  hostname?: string;
  username?: string;
  cpuCount: number;
  collectedAt: string;
  time?: {
    local: string;
    utc: string;
    timezone: string;
    utcOffsetSeconds: number;
  };
  osRelease?: Record<string, string>;
  cpu?: {
    model?: string;
    cores: number;
    threads: number;
  };
  gpus?: Array<{ name: string }>;
  load?: {
    oneMinute: number;
    fiveMinutes: number;
    fifteenMinutes: number;
  };
  rootDisk?: RemoteDiskInfo;
  storage?: RemoteDiskInfo[];
  memoryTotalKb?: number;
  memoryFreeKb?: number;
  memoryAvailableKb?: number;
};

export type RemoteDiskInfo = {
  mountPoint: string;
  device?: string;
  fileSystem?: string;
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  inodes?: number;
  freeInodes?: number;
};

export type RemoteProcessInfo = {
  pid: number;
  ppid: number;
  user?: string;
  state?: string;
  name: string;
  parentName?: string;
  command?: string;
  cpuPercent?: number;
  memoryRss?: number;
  memoryVsz?: number;
  startedAt?: string;
  threads?: number;
  priority?: number;
  nice?: number;
  executable?: string;
  cwd?: string;
  fdCount?: number;
  listeningPorts?: RemoteProcessPort[];
  readBytes?: number;
  writeBytes?: number;
  cgroup?: string;
};

export type RemoteProcessPort = {
  protocol: string;
  address: string;
  port: number;
};

export type RemoteProcessList = {
  name: string;
  version: string;
  schemaVersion?: number;
  collectedAt: string;
  processes: RemoteProcessInfo[];
};

export type DockerContainerState =
  | "running"
  | "paused"
  | "restarting"
  | "exited"
  | "dead"
  | "created";

export type DockerContainerInfo = {
  id: string;
  name: string;
  image: string;
  state: DockerContainerState;
  status: string;
  ports: { host: string; container: string }[];
  networks: { name: string; ip: string; gateway: string }[];
  cpuPercent: number;
  memUsage: string;
  memLimit: string;
  createdAt: string;
  composeProject?: string;
  composeService?: string;
};

export type DockerContainerDetail = {
  id: string;
  name: string;
  image: string;
  state: DockerContainerState;
  platform: string;
  restartPolicy: string;
  hostname?: string;
  networkMode?: string;
  entrypoint?: string[];
  cmd?: string[];
  env: string[];
  workingDir: string;
  networks: { name: string; ip: string; gateway: string }[];
  mounts: { type: string; source: string; destination: string; mode: string }[];
  ports: DockerContainerInfo["ports"];
};

export type DockerImageInfo = {
  id: string;
  repoTag: string;
  size: string;
  created: string;
  dangling: boolean;
};

export type DockerComposeProject = {
  name: string;
  status: "running" | "stopped" | "partial" | "restarting" | "paused";
  rawStatus?: string;
  configFiles: string;
  services: DockerComposeService[];
};

export type DockerComposeService = {
  name: string;
  container?: string;
  image: string;
  status: string;
  ports: string[];
};

export type DockerSystemDf = {
  images: { total: number; active: number; size: string; reclaimable: string };
  containers: { total: number; active: number; size: string; reclaimable: string };
  volumes: { total: number; active: number; size: string; reclaimable: string };
};

export type DockerDashboard = {
  containerTotal: number;
  containerRunning: number;
  imageCount: number;
  composeCount: number;
  networkCount: number;
  volumeCount: number;
  systemDf?: DockerSystemDf;
};

export type DockerNetworkInfo = {
  id: string;
  name: string;
  driver: string;
  scope: string;
};

export type DockerNetworkContainer = {
  name: string;
  ipv4Address: string;
};

export type DockerNetworkDetail = {
  id: string;
  name: string;
  driver: string;
  scope: string;
  subnet?: string;
  gateway?: string;
  containers: DockerNetworkContainer[];
};

export type DockerNetworkCreateRequest = {
  name: string;
  driver?: string;
  subnet?: string;
  gateway?: string;
};

export type DockerVolumeInfo = {
  name: string;
  driver: string;
  mountpoint?: string;
};

export type DockerVolumeDetail = {
  name: string;
  driver: string;
  mountpoint: string;
  createdAt?: string;
  scope?: string;
};

export type DockerContainerCreateRequest = {
  image: string;
  name?: string;
  ports: string[];
  env: string[];
  volumes: string[];
  restartPolicy: "no" | "always" | "unless-stopped" | "on-failure";
  command?: string[];
  entrypoint?: string;
  workingDir?: string;
  network?: string;
  hostname?: string;
  cpus?: string;
  memory?: string;
};

export type RemoteEnvironmentVariable = {
  key: string;
  value: string;
};

export type NginxSource = "bundled" | "stable" | "mainline" | "starssh";

export type NginxChoice = {
  source: NginxSource;
  version: string;
  id: string;
};

export type SiteCertsNginxStatus = {
  source?: NginxSource;
  target: { platform: string; repository: string };
  bundledVersion?: string;
  installed: boolean;
  version?: string;
  rootPath?: string;
  binPath?: string;
  configPath?: string;
  running: boolean;
  pid?: number;
  ports: number[];
  listenerWarning?: string | null;
  portsUnavailable?: boolean;
  uptime?: string;
  errorLog?: string;
  bootEnabled?: boolean;
  bootMethod?: "systemd" | "openrc" | null;
};

export type SiteCertsCa = {
  id: string;
  commonName: string;
  fingerprintSha256: string;
};

export type SiteCertsIssueProgressEvent = {
  taskId: string;
  step: string;
  title: string;
  detail?: string;
};

export type SiteCertsIssueStepStatus = "pending" | "running" | "done" | "error";

export type SiteCertsIssueStep = {
  step: string;
  title: string;
  detail?: string;
  status: SiteCertsIssueStepStatus;
};

export type CertificateAccount = {
  id: string;
  kind: "acme" | "dns";
  provider: string;
  name: string;
  email?: string | null;
  directoryUrl?: string | null;
  zone?: string | null;
  region?: string | null;
};

export type CertificateSettings = {
  method: "http" | "dns" | "manual" | "origin";
  keyType: "EC256" | "EC384" | "RSA2048" | "RSA3072" | "RSA4096";
  acmeAccountId?: string | null;
  dnsAccountId?: string | null;
  directories?: string[];
  script?: string;
};

export type ManualDnsChallenge = {
  orderId: string;
  records: { name: string; value: string }[];
};

export type ManagedCertResult = {
  id: string;
  manual?: ManualDnsChallenge;
  warning?: string;
};

export type SiteCertsCertIssueResult = {
  id: string;
  name: string;
  hosts: string[];
  connectionHost: string;
  connectionPort: number;
  connectionUsername: string;
  certDir: string;
  keyPath: string;
  certPath: string;
  caCertPath: string;
  certType: "public" | "cloudflareOrigin" | "selfSigned" | "external" | "cluster";
  clusterSource?: string;
  expiresAt?: number;
  issuedAt: number;
  updatedAt: number;
  autoRenewEnabled?: boolean;
  renewBeforeDays?: number;
  renewalHttpPort?: number;
  acmeStaging?: boolean;
  acmeCa?: string;
  acmeEmail?: string;
  cloudflareDns?: boolean;
  settings?: CertificateSettings | null;
  deployError?: string;
  lastRenewAttemptAt?: number;
  lastRenewError?: string;
};

export type SiteCertsCertRecord = SiteCertsCertIssueResult;

export type SiteCertsCertFileStatus = {
  exists: boolean;
  path: string;
  size?: number;
  modifiedAt?: string;
  sha256?: string;
  notBefore?: string;
  notAfter?: string;
  errorMessage?: string;
};

export type SiteCertsCertRemoteStatus = {
  certDir: string;
  ok: boolean;
  files: Record<string, SiteCertsCertFileStatus>;
};

export type WebsiteBackendMode = "direct" | "upstream" | "docker";
export type WebsiteBackendProtocol = "http" | "https" | "grpc";

export type WebsiteNginxOptions = {
  http2?: boolean;
  hsts?: boolean;
  hstsSubdomains?: boolean;
  maxBodyMiB?: number | null;
  proxyReadTimeoutSeconds?: number | null;
  websocket?: boolean;
  disableProxyBuffering?: boolean;
  trustForwardedProto?: boolean;
  trustedProxies?: string;
};

export type SiteCertsWebsiteRecord = {
  revision: string;
  name: string;
  domains: string[];
  target: string;
  dockerNetwork?: string;
  staticRoot?: string;
  httpEnabled: boolean;
  httpPort?: number;
  httpsEnabled: boolean;
  httpsPort: number;
  primaryUrl?: string;
  nginxOptions: WebsiteNginxOptions;
  certDir?: string;
  certPath?: string;
  keyPath?: string;
  certExpiresAt?: number | null;
  configPath: string;
  configHash?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
} & (
  | { type: "proxy"; backendMode: WebsiteBackendMode; backendProtocol: WebsiteBackendProtocol }
  | { type: "static"; backendMode?: never; backendProtocol?: never }
);

export type SiteCertsTrustResult = {
  trusted: boolean;
  installedFingerprint?: string;
  certPath?: string;
  refreshCommand?: string;
  osId?: string;
  expectedFingerprint?: string;
  fingerprintMatches: boolean;
  installRequiresRootLike: boolean;
};
