/**
 * On-robot hardware commands ported from robotics-npm:
 * connect / disconnect, start|stop motors|realsense|camera, id, set.
 *
 * Cloud defaults: https://cloud.corebrum.com / wss://cloud.corebrum.com
 */

import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { confirm } from "@inquirer/prompts";
import { ensureActiveMap, publicCatalog, type RobotMap } from "@corebrum/core";
import { execa } from "execa";

import {
  isNpmRuntimeRobotPkg,
  requireRobotPkgDir,
  robotPkgHasInlineStatus,
  robotPkgHasRuntimeDeps,
} from "../util/robot-pkg.js";
import { clearPid, killPid, writePid } from "../util/pidfile.js";
import { getCliPaths, resolveScriptPath } from "../util/paths.js";
import { detectRosDistro } from "../util/env.js";
import {
  advertiseHub,
  publishFleetRecord,
  publishPackCommand,
  readSensorPack,
} from "../util/sensor-pack.js";
import {
  mappingUsesExternalVio,
  readLocalEmbodimentPrefs,
  resolveOdomSource,
} from "../util/motor-drive.js";
import { getActiveRobotId, readConfigObject, readRobots } from "../util/robot-config.js";
import {
  CLOUD_REST,
  ensureRobotId,
  fetchRobotDetails,
  fetchZenohFleet,
  getApiToken,
  getRobotId,
  isCloudRobotRegistered,
  setApiToken,
  setRobotId,
  syncSignedInRobotProfile,
} from "../util/robot-cloud-config.js";
import { dim, err, info, isTty, ok, warn } from "../util/logger.js";
import { loginCommand } from "./cloud-auth.js";
import { registerCommand } from "./register.js";

const COMMS_LOG = "/tmp/synapse-comms.log";

async function pkill(pattern: string): Promise<void> {
  await execa("pkill", ["-f", pattern], { reject: false });
  await new Promise((r) => setTimeout(r, 200));
  // Escalate leftovers — stale comms.js processes keep cloud presence / sockets around.
  await execa("pkill", ["-9", "-f", pattern], { reject: false });
}

async function listCommsPids(): Promise<string[]> {
  try {
    const { stdout, exitCode } = await execa("pgrep", ["-af", "comms.js"], { reject: false });
    if (exitCode !== 0 || !stdout.trim()) return [];
    return stdout
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function spawnDetached(
  command: string,
  args: string[],
  opts?: { cwd?: string; logFile?: string; env?: NodeJS.ProcessEnv },
): number | undefined {
  const stdio: ("ignore" | number)[] = opts?.logFile
    ? ["ignore", openSync(opts.logFile, "a"), openSync(opts.logFile, "a")]
    : ["ignore", "ignore", "ignore"];
  const child = spawn(command, args, {
    detached: true,
    stdio,
    cwd: opts?.cwd,
    env: opts?.env,
  });
  child.unref();
  return child.pid;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function tailLog(path: string, maxChars = 1200): string {
  try {
    const text = readFileSync(path, "utf8");
    return text.length <= maxChars ? text : text.slice(-maxChars);
  } catch {
    return "(no log)";
  }
}

/** Presence needs a Cloud API token and a robot row on the signed-in account. */
async function ensureCloudReadyForConnect(): Promise<void> {
  if (!getApiToken()) {
    if (!isTty) {
      err("Not logged in. Run `synapse login`, then `synapse register`, then `synapse connect`.");
      process.exit(1);
    }
    const wantLogin = await confirm({
      message: "Not logged in to Corebrum Cloud. Log in now? (required for online presence)",
      default: true,
    });
    if (!wantLogin) {
      err("Cloud login is required for connect. Run `synapse login` first.");
      process.exit(1);
    }
    await loginCommand({});
    if (!getApiToken()) {
      err("Login did not store an API token.");
      process.exit(1);
    }
  }

  if (await isCloudRobotRegistered()) {
    return;
  }

  if (!isTty) {
    err("This robot id is not registered on your account. Run `synapse register`, then `synapse connect`.");
    process.exit(1);
  }
  const wantRegister = await confirm({
    message: "This robot is not registered on Corebrum Cloud. Register it now?",
    default: true,
  });
  if (!wantRegister) {
    err("Register this robot before connect. Run `synapse register` first.");
    process.exit(1);
  }
  await registerCommand({ defaults: true });
  if (!(await isCloudRobotRegistered())) {
    err("Register did not claim this robot on Corebrum Cloud.");
    process.exit(1);
  }
}

/** comms.js requires the node-datachannel native binary before the socket opens. */
function assertNodeDataChannelLoads(robotDir: string): void {
  const requireFromRobot = createRequire(join(robotDir, "package.json"));
  try {
    requireFromRobot("node-datachannel");
  } catch (e) {
    err("node-datachannel native module failed to load — cloud WebRTC cannot start.");
    err(e instanceof Error ? e.message : String(e));
    err("Fix: reinstall Corebrum Synapse (Super+Space Updates → Corebrum Synapse), or:");
    err(`  cd ${getCliPaths().installDir} && pnpm rebuild node-datachannel`);
    process.exit(1);
  }
}

/**
 * Wait for a stable signaling session. A missing API token used to leave
 * comms.js alive while the server disconnected it in a loop, and the CLI
 * still printed "Robot connected."
 */
async function waitForStableSignaling(pid: number): Promise<void> {
  const deadline = Date.now() + 10000;
  let connectedAt: number | null = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (!isPidAlive(pid)) {
      err("comms.js exited — robot did not stay connected.");
      err(`Last log output:\n${tailLog(COMMS_LOG)}`);
      process.exit(1);
    }
    let log = "";
    try {
      log = readFileSync(COMMS_LOG, "utf8");
    } catch {
      continue;
    }
    if (/Connected to signaling server/.test(log) && connectedAt === null) {
      connectedAt = Date.now();
    }
    if (
      /Disconnected from signaling server/.test(log) ||
      /io server disconnect/i.test(log)
    ) {
      await pkill("comms.js");
      err("Signaling server closed the session — this robot is not online.");
      err("Usually the API token is missing or this robot id is not registered.");
      err("Fix: synapse login && synapse register && synapse connect");
      err(`Last log output:\n${tailLog(COMMS_LOG)}`);
      process.exit(1);
    }
    // Stay online briefly so a bounce-disconnect loop fails this check.
    if (connectedAt !== null && Date.now() - connectedAt >= 2500) {
      return;
    }
  }
  await pkill("comms.js");
  if (connectedAt === null) {
    err("No signaling handshake in time — robot did not come online.");
  } else {
    err("Signaling did not stay connected long enough — robot is not online.");
  }
  err(`Last log output:\n${tailLog(COMMS_LOG)}`);
  process.exit(1);
}

export async function connectCommand(opts: { server?: string }): Promise<void> {
  const dir = requireRobotPkgDir();
  const comms = join(dir, "comms.js");
  if (!existsSync(comms)) {
    err(`comms.js not found at ${comms}`);
    process.exit(1);
  }

  if (!robotPkgHasRuntimeDeps(dir)) {
    const installRobot = join(getCliPaths().installDir, "packages", "synapse-robot");
    err(`Robot package at ${dir} has no installed deps (socket.io-client, …).`);
    if (isNpmRuntimeRobotPkg(dir)) {
      err(
        `CLI fell back to the npm runtime/ snapshot (sources only). Expected a deps-installed tree at ${installRobot}.`,
      );
    }
    err(`Fix now:  cd ${getCliPaths().installDir} && pnpm install`);
    err("Or:       synapse init --force");
    err("Then:     synapse connect");
    process.exit(1);
  }

  await ensureCloudReadyForConnect();
  assertNodeDataChannelLoads(dir);

  // Avoid stacking multiple silent comms processes.
  await pkill("comms.js");
  await new Promise((r) => setTimeout(r, 400));
  const leftovers = await listCommsPids();
  if (leftovers.length > 0) {
    warn("comms.js still running after pkill — trying once more:");
    for (const line of leftovers) warn(`  ${line}`);
    await pkill("comms.js");
    await new Promise((r) => setTimeout(r, 400));
  }

  const id = await ensureRobotId();
  try {
    const synced = await syncSignedInRobotProfile();
    if (synced === "push") info("Uploaded the hardware profile to Corebrum Cloud.");
    if (synced === "pull") info("Saved the hardware profile from Corebrum Cloud.");
  } catch {
    warn("Could not sync the hardware profile with Corebrum Cloud.");
  }

  try {
    const fleet = await fetchZenohFleet();
    const hub = fleet?.hubEndpoints?.[0];
    await advertiseHub(hub);
    if (fleet && fleet.hubEndpoints.length > 0) {
      await publishFleetRecord(fleet);
      info(`Zenoh hub for sensor packs: ${hub}`);
    }
  } catch {
    warn("Could not advertise the Zenoh hub. Sensor packs stay on their saved transport.");
  }

  const args = ["--max-old-space-size=1024", "--expose-gc", comms];
  if (opts.server) {
    let s = opts.server.toLowerCase();
    if (!s.startsWith("ws")) s = `ws://${s}`;
    args.push("--server", s);
  }

  info(`Starting ${comms}`);
  info(`Logs: ${COMMS_LOG}`);
  info(`CLI: synapse (inlineStatus=${robotPkgHasInlineStatus(dir) ? "yes" : "no"})`);
  if (!robotPkgHasInlineStatus(dir)) {
    warn(
      "This comms.js is outdated (no in-process remote status). /remote hardware indicators will fail.",
    );
    warn("Fix: cd ~/Projects/synapse && git pull origin main");
    warn("  or: synapse init --force && synapse connect");
  }
  // Fresh log each connect so boot markers are easy to grep.
  try {
    writeFileSync(COMMS_LOG, "");
  } catch {
    /* ignore */
  }
  const pid = spawnDetached("node", args, { cwd: dir, logFile: COMMS_LOG });
  if (pid === undefined) {
    err("Failed to spawn comms.js");
    process.exit(1);
  }

  await waitForStableSignaling(pid);

  const running = await listCommsPids();
  if (running.length > 1) {
    warn(`Multiple comms.js processes running (${running.length}) — presence/status will be wrong:`);
    for (const line of running) warn(`  ${line}`);
  }

  ok("Robot connected.");
  try {
    const pack = await readSensorPack();
    if (pack) {
      const state = pack.streaming === false ? "paused" : "streaming";
      info(
        `Sensor pack: ${pack.model || "unknown"}${pack.serial ? ` ${pack.serial}` : ""} (${state})`,
      );
    } else {
      info("No sensor pack on the graph. Local RealSense topics stay in use.");
    }
  } catch {
    info("No sensor pack on the graph. Local RealSense topics stay in use.");
  }
  info(`ROBOT ID: ${id}`);
  info(`pid ${pid}`);
  info(`Cloud: ${CLOUD_REST} (override with -s)`);
  info("Verify: pgrep -af comms.js && tail -20 /tmp/synapse-comms.log");
}

export async function disconnectCommand(): Promise<void> {
  await pkill("comms.js");
  ok("Robot disconnected.");
}

export async function idCommand(): Promise<void> {
  const id = (await ensureRobotId()) || getRobotId();
  process.stdout.write(`ROBOT ID: ${id ?? "(none)"}\n`);
}

export async function setCommand(opts: { token?: string; id?: string }): Promise<void> {
  if (!opts.token && !opts.id) {
    err("Provide --token and/or --id (API token from cloud.corebrum.com).");
    process.exit(1);
  }
  if (opts.token) {
    setApiToken(opts.token);
    ok(`API token saved.`);
  }
  if (opts.id) {
    setRobotId(opts.id);
    ok(`ROBOT ID: ${opts.id}`);
  }
}

export interface MotorsStartOptions {
  backend?: string;
  pins?: string;
  encoderpins?: string;
  device?: string;
  odom?: boolean;
  noOdom?: boolean;
  tpr?: string;
}

export async function startMotorsCommand(opts: MotorsStartOptions = {}): Promise<void> {
  const dir = requireRobotPkgDir();
  const script = join(dir, "start-motors.js");
  if (!existsSync(script)) {
    err(`start-motors.js not found at ${script}`);
    process.exit(1);
  }

  const { readLocalEmbodimentPrefs, shouldPublishMotorOdom } = await import(
    "../util/motor-drive.js"
  );
  let noOdom = opts.noOdom === true;
  let odom = opts.odom === true;
  if (!odom && !noOdom) {
    if (!shouldPublishMotorOdom(readLocalEmbodimentPrefs())) {
      noOdom = true;
    }
  }

  const args = [script];
  if (opts.backend) args.push("-b", opts.backend);
  if (opts.pins) args.push("-p", opts.pins);
  if (opts.encoderpins) args.push("-e", opts.encoderpins);
  if (opts.device) args.push("-d", opts.device);
  if (odom) args.push("--odom");
  if (noOdom) args.push("--no-odom");
  if (opts.tpr) args.push("--tpr", opts.tpr);

  try {
    await execa(process.execPath, args, { stdio: "inherit", cwd: dir });
    ok("Robot motors started.");
  } catch (e) {
    warn(`start motors failed: ${e instanceof Error ? e.message : String(e)}`);
    warn("See /tmp/synapse-motors.log (or: synapse logs motors)");
    process.exit(1);
  }
}

export async function stopMotorsCommand(): Promise<void> {
  await pkill("motors-rpi5.js");
  await pkill("motors-firmata.js");
  await pkill("motors-jetson.js");
  ok("Robot motors stopped.");
}

export async function startCameraCommand(opts: {
  device?: string;
  resolution?: string;
  fps?: string;
}): Promise<void> {
  const dir = requireRobotPkgDir();
  const script = join(dir, "camera-2d-ros.js");
  if (!existsSync(script)) {
    err(`camera-2d-ros.js not found at ${script}`);
    process.exit(1);
  }
  const args = [script];
  if (opts.device) args.push("--device", opts.device);
  if (opts.resolution) args.push("--resolution", opts.resolution);
  if (opts.fps) args.push("--fps", opts.fps);
  spawnDetached("node", args);
  ok("Robot camera started.");
}

export async function stopCameraCommand(): Promise<void> {
  await pkill("camera-2d-ros.js");
  ok("Robot camera stopped.");
}

export async function startRealsenseCommand(opts: {
  pointcloud?: boolean;
  full?: boolean;
  model?: string;
  extraEnv?: Record<string, string>;
  softFail?: boolean;
}): Promise<void> {
  const script = resolveScriptPath("start_realsense.sh");
  if (!existsSync(script)) {
    err(`start_realsense.sh not found at ${script}`);
    err("Upgrade the CLI (`npm i -g synapse@latest`) or run `synapse init --force` to refresh ~/synapse/scripts.");
    process.exit(1);
  }
  const ros = detectRosDistro();
  const distro = ros.distro ?? "jazzy";
  const args = [script, distro];
  if (opts.pointcloud) args.push("--pointcloud");
  if (opts.full) args.push("--full");

  let model = opts.model;
  if (!model && !opts.full) {
    const details = await fetchRobotDetails();
    model = details.camera;
  }
  if (model) args.push(`--model=${model}`);

  const pack = await readSensorPack();
  if (pack) {
    const started = await publishPackCommand("start");
    if (started) {
      ok(`Sensor pack ${pack.model || ""} streaming.`.replace(/\s+/g, " ").trim());
      return;
    }
    warn("Sensor pack is on the graph, but /brain/command was not published. Local RealSense was not started.");
    if (opts.softFail) return;
    process.exit(1);
  }

  try {
    await execa("bash", args, {
      stdio: "inherit",
      env: { ...process.env, ...opts.extraEnv },
    });
    ok("Robot realsense started.");
  } catch (e) {
    warn(`start realsense failed: ${e instanceof Error ? e.message : String(e)}`);
    if (opts.softFail) return;
    process.exit(1);
  }
}

export async function stopRealsenseCommand(opts: { quiet?: boolean } = {}): Promise<void> {
  const pack = await readSensorPack();
  if (pack) {
    await publishPackCommand("stop");
    if (!opts.quiet) info(`Paused sensor pack ${pack.model || ""}`.trim());
  }
  const script = resolveScriptPath("stop_realsense.sh");
  if (existsSync(script)) {
    await execa("bash", [script], {
      stdio: opts.quiet ? "ignore" : "inherit",
      reject: false,
    });
  } else {
    await pkill("realsense2_camera_node");
    await pkill("ros2 launch realsense2_camera");
  }
  if (!opts.quiet) ok("Robot realsense stopped.");
}

export async function startBatteryCommand(): Promise<void> {
  const script = resolveScriptPath("start_battery.sh");
  if (!existsSync(script)) {
    err(`start_battery.sh not found at ${script}`);
    err("Upgrade the CLI (`npm i -g synapse@latest`) or run `synapse init --force` to refresh ~/synapse/scripts.");
    process.exit(1);
  }
  const ros = detectRosDistro();
  if (!ros.distro) {
    err("No ROS 2 installation detected under /opt/ros/. Install ROS 2 first.");
    process.exit(1);
  }
  try {
    await execa("bash", [script, ros.distro], { stdio: "inherit" });
    ok("Battery publisher started (or skipped when no battery is present).");
  } catch (e) {
    warn(`start battery failed: ${e instanceof Error ? e.message : String(e)}`);
    warn("See /tmp/synapse-battery.log (or: synapse logs battery)");
    process.exit(1);
  }
  // Record the running node pid so `synapse status` and `synapse down` see it.
  try {
    const { stdout, exitCode } = await execa("pgrep", ["-f", "synapse_bringup.linux_sysfs_battery"], {
      reject: false,
    });
    if (exitCode === 0 && stdout.trim()) {
      const pid = Number.parseInt(stdout.trim().split("\n")[0] ?? "", 10);
      if (Number.isFinite(pid) && pid > 0) writePid("battery", pid);
    }
  } catch {
    // pgrep missing or no match — status will still use hw pattern when running
  }
}

export async function stopBatteryCommand(opts: { quiet?: boolean } = {}): Promise<void> {
  const script = resolveScriptPath("stop_battery.sh");
  if (existsSync(script)) {
    await execa("bash", [script], {
      stdio: opts.quiet ? "ignore" : "inherit",
      reject: false,
    });
  } else {
    await pkill("synapse_bringup.linux_sysfs_battery");
  }
  clearPid("battery");
  if (!opts.quiet) ok("Battery publisher stopped.");
}

function configuredNamespace(): string {
  const obj = readConfigObject();
  const { robots } = readRobots(obj);
  const activeId = getActiveRobotId(obj);
  const match = robots.find((r) => r.id === activeId);
  const fromRobot = (obj["robot"] as { namespace?: string } | undefined)?.namespace;
  return (match?.namespace ?? fromRobot ?? "").trim();
}

const MAPPING_LOG = "/tmp/synapse-mapping.log";
const NAVIGATE_LOG = "/tmp/synapse-navigate.log";
const VIO_LOG = "/tmp/synapse-vio.log";

function mappingOdomEnv(): Record<string, string> {
  const prefs = readLocalEmbodimentPrefs();
  const source = resolveOdomSource(prefs);
  const env: Record<string, string> = {};
  if (mappingUsesExternalVio(prefs)) {
    env.SYNAPSE_VIO_ODOM = "1";
  } else if (source === "wheel") {
    env.SYNAPSE_WHEEL_ODOM = "1";
  }
  return env;
}

export async function startVioCommand(): Promise<void> {
  const script = resolveScriptPath("start_vio.sh");
  if (!existsSync(script)) {
    err(`start_vio.sh not found at ${script}`);
    process.exit(1);
  }
  const ros = detectRosDistro();
  if (!ros.distro) {
    err("No ROS 2 installation detected under /opt/ros/. Install ROS 2 Humble or Jazzy first.");
    process.exit(1);
  }
  try {
    await execa("bash", [script, ros.distro], { stdio: "inherit" });
    ok(`VIO stack started. Log: ${VIO_LOG}`);
  } catch (e) {
    warn(`start vio failed: ${e instanceof Error ? e.message : String(e)}`);
    dim(`See ${VIO_LOG} and corebrum-os docs/installation/jetson-vio.md`);
    process.exit(1);
  }
}

export async function stopVioCommand(): Promise<void> {
  const patterns = [
    "isaac_ros_visual_slam",
    "start_vio.sh",
    "realsense2_camera_node",
  ];
  for (const pattern of patterns) {
    await pkill(pattern);
  }
  ok("VIO stack stopped.");
}

export interface MappingLaunchOptions {
  /** Room map to launch. Default: the active map, creating "Room" when none exist. */
  map?: RobotMap;
  /** Keep the database. Default: true when that database file already exists. */
  keep?: boolean;
  /** Launch RTAB-Map in localization mode (room switch). */
  localize?: boolean;
  /** Skip human status lines so --json stdout stays a single object. */
  quiet?: boolean;
}

export async function startMappingCommand(opts: MappingLaunchOptions = {}): Promise<void> {
  const script = resolveScriptPath("start_mapping.sh");
  if (!existsSync(script)) {
    err(`start_mapping.sh not found at ${script}`);
    err("Upgrade the CLI (`npm i -g synapse@latest`) or run `synapse init --force`.");
    process.exit(1);
  }
  const ros = detectRosDistro();
  if (!ros.distro) {
    err("No ROS 2 installation detected under /opt/ros/. Install ROS 2 Humble or Jazzy first.");
    process.exit(1);
  }
  const pack = await readSensorPack();
  if (pack && pack.metric_depth === false && process.env.SYNAPSE_ALLOW_SCALED_DEPTH !== "1") {
    warn(
      "Sensor pack depth is scaled monocular depth. Mapping and VIO stay on a metric RealSense. Set SYNAPSE_ALLOW_SCALED_DEPTH=1 to continue.",
    );
    return;
  }
  const map = opts.map ?? ensureActiveMap();
  const keep = opts.keep ?? existsSync(map.databasePath);
  const ns = configuredNamespace();
  if (mappingUsesExternalVio(readLocalEmbodimentPrefs())) {
    const vioScript = resolveScriptPath("start_vio.sh");
    if (!existsSync(vioScript)) {
      err(`start_vio.sh not found at ${vioScript}`);
      process.exit(1);
    }
    spawnDetached("bash", [vioScript, ros.distro], { logFile: VIO_LOG });
    if (!opts.quiet) {
      info(`VIO starting in background (${VIO_LOG}). Wait for /odom before driving.`);
    }
  }
  // start_mapping.sh stops a previous stack and a teleop RealSense. Doing that
  // here blocks ARC until the RPC times out, so the Maps page stays empty.
  const pid = spawnDetached("bash", [script, ros.distro], {
    logFile: MAPPING_LOG,
    env: {
      ...process.env,
      SYNAPSE_ROBOT_NAMESPACE: ns,
      SYNAPSE_MAP_DATABASE: map.databasePath,
      SYNAPSE_KEEP_MAP: keep ? "1" : "0",
      SYNAPSE_MAP_LOCALIZE: opts.localize ? "1" : "0",
      ...mappingOdomEnv(),
    },
  });
  if (opts.quiet) return;
  const mode = opts.localize ? "localizing" : keep ? "resuming" : "mapping";
  const line = `${map.label}: ${mode}${pid ? ` (pid ${pid})` : ""}. Log: ${MAPPING_LOG}`;
  if (isTty) {
    ok(line);
    return;
  }
  // ARC stores the catalog from stdout. Human text goes to stderr.
  process.stdout.write(`${JSON.stringify(publicCatalog())}\n`);
  process.stderr.write(`${line}\n`);
}

export async function stopMappingCommand(opts: { quiet?: boolean } = {}): Promise<void> {
  const patterns = [
    "rtabmap_nav2.launch.py",
    "start_mapping.sh",
    "rtabmap",
    "nav2_container",
    "bt_navigator",
    "controller_server",
    "planner_server",
    "behavior_server",
    "smoother_server",
    "waypoint_follower",
    "velocity_smoother",
    "route_server",
    "collision_monitor",
    "docking_server",
    "lifecycle_manager_navigation",
    "synapse_explore",
    "camera_stamp_fix",
    "static_tf_base_link",
    "cmd_vel_relay",
  ];
  for (const pattern of patterns) {
    await pkill(pattern);
  }
  if (!opts.quiet) ok("Mapping stack stopped.");
}

function finiteCoord(value: number, label: string, limit: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > limit) {
    err(`${label} must be a finite number within ±${limit}.`);
    process.exit(2);
  }
  return value;
}

export async function navigateCommand(opts: { x: number; y: number; yaw?: number }): Promise<void> {
  const script = resolveScriptPath("navigate_to.sh");
  if (!existsSync(script)) {
    err(`navigate_to.sh not found at ${script}`);
    err("Upgrade the CLI (`npm i -g synapse@latest`) or run `synapse init --force`.");
    process.exit(1);
  }
  const ros = detectRosDistro();
  if (!ros.distro) {
    err("No ROS 2 installation detected under /opt/ros/. Install ROS 2 Humble or Jazzy first.");
    process.exit(1);
  }
  const x = finiteCoord(opts.x, "x", 500);
  const y = finiteCoord(opts.y, "y", 500);
  const yaw = finiteCoord(opts.yaw ?? 0, "yaw", 6.3);
  const z = Math.sin(yaw / 2);
  const w = Math.cos(yaw / 2);
  const ns = configuredNamespace();
  const pid = spawnDetached(
    "bash",
    [script, ros.distro, x.toFixed(3), y.toFixed(3), z.toFixed(6), w.toFixed(6)],
    {
      logFile: NAVIGATE_LOG,
      env: {
        ...process.env,
        SYNAPSE_ROBOT_NAMESPACE: ns,
      },
    },
  );
  ok(
    `Navigate goal sent (${x.toFixed(3)}, ${y.toFixed(3)}, yaw ${yaw.toFixed(3)})${pid ? ` pid ${pid}` : ""}. Log: ${NAVIGATE_LOG}`,
  );
}

/** Dispatch for `synapse start <target>` / `stop <target>`. */
export async function startServiceCommand(
  target: string,
  opts: MotorsStartOptions & {
    pointcloud?: boolean;
    full?: boolean;
    model?: string;
    device?: string;
    resolution?: string;
    fps?: string;
  },
): Promise<void> {
  switch (target.toLowerCase()) {
    case "motors":
      await startMotorsCommand(opts);
      break;
    case "realsense":
      await startRealsenseCommand({
        pointcloud: opts.pointcloud,
        full: opts.full,
        model: opts.model,
      });
      break;
    case "camera":
      await startCameraCommand(opts);
      break;
    case "mapping":
      await startMappingCommand();
      break;
    case "vio":
      await startVioCommand();
      break;
    case "battery":
      await startBatteryCommand();
      break;
    default:
      err(
        `Unknown start target "${target}". Use motors | realsense | camera | mapping | vio | battery.`,
      );
      process.exit(1);
  }
}

async function stopEyesCommand(): Promise<void> {
  const pid = killPid("eyes");
  clearPid("eyes");
  if (pid) ok(`Stopped eyes (pid ${pid}).`);
  else info("Eyes are not running.");
}

export async function stopServiceCommand(target: string): Promise<void> {
  switch (target.toLowerCase()) {
    case "motors":
      await stopMotorsCommand();
      break;
    case "realsense":
      await stopRealsenseCommand();
      break;
    case "camera":
      await stopCameraCommand();
      break;
    case "mapping":
      await stopMappingCommand();
      break;
    case "vio":
      await stopVioCommand();
      break;
    case "eyes":
      await stopEyesCommand();
      break;
    case "battery":
      await stopBatteryCommand();
      break;
    default:
      err(`Unknown stop target "${target}". Use motors | realsense | camera | mapping | eyes | battery.`);
      process.exit(1);
  }
}
