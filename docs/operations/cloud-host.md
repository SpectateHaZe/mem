# Running Mem on a Linux server

How a maintainer's always-on Mem server is laid out, and how to restart, update, and back it up.
The [remote access guide](../user/remote-access.md) covers pairing and routes from the client side.

## Layout

| What                   | Where                                                                  |
| ---------------------- | ---------------------------------------------------------------------- |
| Service unit           | `/etc/systemd/system/mem.service`, runs as the unprivileged `mem` user |
| Node (pinned to repo)  | `/opt/mem/node`, separate from any system Node other apps use          |
| Server build           | `/opt/mem/src`, a clone of the `mem-features` branch                   |
| Data (T3 home)         | `/home/mem/.mem`, database at `userdata/statev2.sqlite`                |
| Provider API keys      | `/home/mem/.mem/provider.env`, mode 600, loaded by the unit            |
| Projects and worktrees | `/home/mem/...`, mirroring the original machine's home layout          |

The server binds to `127.0.0.1:3773` only. Tailscale Serve publishes it over HTTPS on the
tailnet (`tailscale serve --bg --https=443 http://127.0.0.1:3773`; the mapping persists), so
nothing is reachable from the public internet and the firewall only needs SSH. Pairing tokens
are still required on the tailnet.

The unit runs `node /opt/mem/src/apps/server/dist/bin.mjs serve --base-dir /home/mem/.mem
--host 127.0.0.1 --port 3773 --no-browser` with `Restart=always`, so it starts on boot and
comes back after a crash. `MemoryHigh`/`MemoryMax` keep runaway agents from starving other
services on the box.

## Everyday commands

Run these as root on the server.

| Task          | Command                                                  |
| ------------- | -------------------------------------------------------- |
| Status        | `systemctl status mem`                                   |
| Restart       | `systemctl restart mem` (interrupts running agent turns) |
| Follow logs   | `journalctl -u mem -f`                                   |
| Stop / start  | `systemctl stop mem` / `systemctl start mem`             |
| HTTPS mapping | `tailscale serve status`                                 |

Mem CLI commands run as the `mem` user against the same data directory:

```sh
sudo -iu mem node /opt/mem/src/apps/server/dist/bin.mjs <command> --base-dir /home/mem/.mem
```

- New device: `pair --ttl 1h --label <name>`, then open
  `https://<host>.<tailnet>.ts.net/pair#token=<token>` on that device. The printed URL says
  `127.0.0.1`; swap in the tailnet host.
- See or revoke devices: `auth session list`, `auth session revoke <id>`.

## Update

```sh
sudo -iu mem sh -c 'cd /opt/mem/src && git pull --ff-only && pnpm install --frozen-lockfile \
  && pnpm exec vp run --filter t3 build'
systemctl restart mem
```

The build includes the web client, so browsers pick up the new UI after a reload. Mobile and
remote desktop clients reconnect on their own.

## Back up

The database can be copied while the server runs; SQLite's backup API takes a consistent
snapshot:

```sh
sudo -iu mem sqlite3 /home/mem/.mem/userdata/statev2.sqlite ".backup '/home/mem/backup-$(date +%F).sqlite'"
```

For a full restore point, stop the service and archive `/home/mem/.mem` (database, settings,
attachments, secrets) plus any project folders under `/home/mem` that are not pushed to a remote.
To restore, stop the service, put the files back owned by `mem`, and start it.

## Moving data from another machine

Copy the source database with a read-only `VACUUM INTO`, never the live file. Before the first
start on the server:

- Rewrite path-valued strings (project roots, worktree paths, session `cwd`s) to the new layout;
  `projection_projects.workspace_root` is the project root that the server reads.
- Clear machine-bound rows, as `apps/server/scripts/migrate-dev-db.ts` does (`CLEARED_TABLES`).
- Leave scheduled tasks disabled until you have reviewed them.

Any run still marked running in the copy gets a restart continuation on first boot. Do the final
copy before signing provider CLIs in on the server, so those continuations fail instead of
re-running work the old machine already did.

## Cloud mode and local compute offload

Clients can choose **Cloud** at first launch or in **Settings → Environments → Run mode** to make
this server their default home across desktop, web, and mobile. Connecting or updating from a
client over SSH uses the layout above (`/opt/mem/src`, `/home/mem/.mem`, `mem.service`, port
`3773`) and mints a one-time pairing link mapped to the Tailscale HTTPS origin.

To offload heavy CPU/GPU tasks (builds, ML, video encoding, heavy test suites) back to a local
workstation while keeping threads and files on the VDS, link that machine from the VDS and mark it
as a **Compute worker** (`computeEnvironmentIds` in server settings). Delegated worktree tasks
automatically snapshot uncommitted and untracked files to the compute machine via
`/api/peer/workspace-sync/*` and apply the resulting binary diff back on completion.

Screen tools (`computer_screenshot`, `computer_act`) on a host with compute machines act on the
linked computer that sent the thread's latest message, over the same peer link. That computer
enforces its own `linkedDeviceAccess` setting and accepts only links paired with full access.
A call never falls back to the VDS's own screen. `device_*` tools are not forwarded, because their
sessions belong to a thread; agents delegate that work to the computer instead. Preview stays on
the VDS.
