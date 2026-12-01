# Remote Monitor

Open a saved SSH host in ChatGPT Desktop to see CPU, memory, swap, filesystem usage and network traffic. Each monitored Linux host records a sample every minute and keeps seven days locally. The archive continues while your computer sleeps, shuts down or loses its network connection.

![Remote Monitor with simulated data](plugins/remote-monitor/assets/preview.png)

## Open the panel

Open the **SSH project conversation** in ChatGPT Desktop. In its right panel, select **+ → Remote Monitor**. Opening the panel checks the collector on that machine, installs it on first use and starts its timer if needed. The title shows the remote machine's hostname and the charts open on its last hour. Use **Settings → Time range** to change the view. The panel reads the machine that runs the conversation through the existing SSH connection. [SSH projects](https://learn.chatgpt.com/docs/remote-connections#connect-to-an-ssh-host) · [Plugin extensions](https://developers.openai.com/plugins/build/extensions)

## Install for an SSH project

Clone the repository on the computer with your saved SSH alias. The alias must connect to the same remote account used by the Desktop project. That account needs Node.js 22 or later and the Codex CLI.

```sh
git clone https://github.com/johnsilverdc1998/remote-monitor.git
cd remote-monitor
node plugins/remote-monitor/manage.cjs install-panel my-server
```

The command installs the panel in the remote account's plugin catalog without sudo. When the remote app server is running, the installer refreshes its open conversations through the account's Unix socket. Reopen the right panel's **+** menu to see the entry. If the installer reports that a new conversation is needed, open one in the same SSH project. Live and history queries run directly on the remote host.

## Optional installation for local conversations

Install as the operating system user who runs ChatGPT Desktop. The plugin uses Node.js 22 or later and OpenSSH. The repository contains the built package. From its root, run:

```sh
codex plugin marketplace add .
codex plugin add remote-monitor@local-ssh-tools
codex plugin list --marketplace local-ssh-tools --json
```

In a local Work or Codex conversation, open the right panel's **+** menu, select **Remote Monitor**, then choose a saved SSH alias in **Settings → Host**. Choosing the host triggers collector setup for that machine. To refresh this installation after a build, repeat the second command. To remove it, run `codex plugin remove remote-monitor@local-ssh-tools`. [Local marketplaces](https://developers.openai.com/plugins/build/plugins) · [Desktop MCP servers](https://developers.openai.com/plugins/deploy/desktop-only)

## Automatic remote archiving

The dashboard checks the collector once when it opens on a host. A healthy timer keeps its schedule and existing history. A first installation records a sample immediately. Subsequent samples run every minute, even with Desktop closed. Each host needs Linux with systemd and Python 3 with SQLite at `/usr/bin/python3`. CPU and network rates appear after two consecutive samples.

On an existing system installation the panel uses `remote-monitor-archive.timer` and its private database at `/var/lib/remote-monitor-archive/history.sqlite3`. Starting a stopped system timer requires permission through systemd or noninteractive sudo. Root installs use the same system timer.

On a new host the panel installs a timer for the SSH account. The agent and private database live in `~/.local/share/remote-monitor/collector/`. The installer enables lingering for that user so the user manager starts at boot and stays active after the last SSH connection closes. If host policy prevents a persistent user timer, the installer can use an authorized system installation instead. A setup error appears in the panel with a **Retry** button. Live metrics and previously recorded history remain available when the SSH account can read them. [systemd timers](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html) · [User lingering](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)

For administrative provisioning or an explicit update, run this command with the same SSH alias. It refreshes an existing user collector or provisions the system service using root or noninteractive sudo.

```sh
node plugins/remote-monitor/manage.cjs install my-server
```

To pause until the next panel open, run `systemctl --user disable --now remote-monitor-archive.timer` for a user timer or `sudo systemctl disable --now remote-monitor-archive.timer` for a system timer.

### Migrate an older installation

Enable archiving on each monitored host first. On the old collector, stop its timer and import each host's successful samples. The importer verifies each retained record. For overlapping minutes, the archive preserves both observations and the chart uses the native remote sample.

```sh
systemctl --user disable --now remote-monitor.timer
node plugins/remote-monitor/manage.cjs import-legacy my-server
```

## Read the charts

Move the pointer close to a line to see its name, meaning, sample time and measured value. Network distinguishes received (Rx) and transmitted (Tx) bytes per second. Keyboard users can focus a chart, use Left and Right to inspect samples, and use Up and Down to switch network lines. Escape dismisses the tooltip. The hit test follows the drawn segments and snaps to an actual observation. [Chart.js interactions](https://www.chartjs.org/docs/latest/configuration/interactions.html) · [Chart.js tooltips](https://www.chartjs.org/docs/latest/configuration/tooltip.html)

The historical views refresh every minute. The last hour displays every sample. The 24-hour and seven-day views plot the last observation in each time bucket. A dashed outline with a translucent fill marks missing minutes on each affected chart. Hover over a gap for its time range. The current minute appears after the remote transaction commits. Live view samples on demand about every ten seconds and keeps the most recent 60 observations in panel memory. [Missing-data example](plugins/remote-monitor/assets/preview-gaps.png)

| Metric | Measurement |
| --- | --- |
| CPU | Change in the first eight CPU counters in /proc/stat, excluding idle and I/O wait from busy time. Archived values span consecutive minutes. Live values span about one second. |
| Memory | MemTotal minus MemAvailable. |
| Disk | Used and total bytes for each mounted local filesystem. The percentage uses space available to ordinary users. The label shows the mount point and the tooltip identifies the device. |
| Swap | SwapTotal minus SwapFree. A zero total displays as “Swap not configured”. |
| Network | Sum of receive and transmit byte deltas across non-loopback interfaces divided by elapsed remote uptime. Bridge and virtual interfaces can count the same traffic more than once. |

Disk cards appear above Network. The Linux agent reads the mount table and calls statvfs once per filesystem. Root, local device-backed mounts and ZFS datasets are eligible. Bind mounts and shared btrfs subvolumes are counted once. Unmounted drives have no filesystem-usage curve. Previous archives continue to supply root usage. Other disks show missing intervals until their first observation.

A new baseline supplies capacity immediately. CPU and network need two consecutive samples from the same boot. Counter resets and interface changes leave a gap in the affected metric. Sizes and rates use binary units. [Linux procfs](https://www.kernel.org/doc/html/latest/filesystems/proc.html)

## SSH connections

The optional local conversation panel reads concrete aliases from the desktop user's ~/.ssh/config. It supports top-level and Host * includes and standard glob patterns. Use an explicit alias for conditional includes or variable-based configurations. OpenSSH resolves the account, port, key and jump host. Verify the host fingerprint and make the key or SSH agent available to Desktop. The per-filesystem live probe requires /usr/bin/python3 and Linux procfs. The local conversation panel falls back to a mount-table and df probe with sh, awk and sleep on older targets without Python.

Connections use batch mode and strict host key checking. The plugin disables key updates, forwarding and multiplexing. It allows up to three concurrent requests, shares identical requests and caches successful results for four seconds. Live probes have a 12-second timeout and history queries have a 15-second timeout. Failed panel requests retry after 10, 20, 40 and then 60 seconds. Hidden panels pause polling. [OpenSSH configuration](https://man.openbsd.org/ssh_config)

## Development

Before the first release, both the plugin and npm package use version 1.0.0. The panel uses the same dashboard URI across updates. Earlier dashboard links remain readable. The SSH plugin's launch arguments identify the installed build so the app server can refresh its connection. Run the build and tests on Linux with Chrome or Chromium available. Set CHROME_BIN to select a browser executable.

```sh
npm ci
npm test
npm audit --omit=dev
```

The tests cover packaged panel discovery, remote history, live probes, retention, migration, missing intervals and narrow layouts. SSH calls use local test fixtures. The built plugin is in plugins/remote-monitor/.
