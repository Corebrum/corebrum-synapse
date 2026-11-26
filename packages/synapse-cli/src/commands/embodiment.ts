/**
 * `synapse embodiment` — local compute + GPIO / Firmata motor setup.
 *
 * Saves configstore motorBackend, motorPins, and compute. Used by start-motors.js
 * and synapse up real. Optionally PATCHes Corebrum Cloud when signed in.
 */

import { confirm, input, select } from "@inquirer/prompts";

import {
  CAMERA_PROFILES,
  COMPUTE_CHOICES,
  DEFAULT_PINS,
  MOTOR_BACKENDS,
  VIO_BACKENDS,
  type CameraProfile,
  type MotorBackend,
  type OdomSource,
  type VioBackend,
  inferMotorBackendFromCompute,
  readLocalEmbodimentPrefs,
  setLocalEmbodimentPrefs,
  suggestDefaults,
} from "../util/motor-drive.js";
import {
  fetchRobotDetails,
  getApiToken,
  getRobotId,
  isCloudRobotRegistered,
  patchCloudRobotEmbodiment,
} from "../util/robot-cloud-config.js";
import { dim, err, header, info, ok, warn } from "../util/logger.js";

export interface EmbodimentOptions {
  /** setup | show */
  action?: string;
  backend?: string;
  pins?: string;
  compute?: string;
  device?: string;
  /** true = PATCH Cloud; false = skip; undefined = ask when signed in. */
  syncCloud?: boolean;
  yes?: boolean;
}

const BACKEND_LABELS: Record<MotorBackend, string> = {
  jetson: "Jetson native GPIO (JETGPIO)",
  rpi: "Raspberry Pi GPIO",
  firmata: "Arduino Firmata (USB serial)",
};

export async function embodimentCommand(opts: EmbodimentOptions = {}): Promise<void> {
  const action = (opts.action ?? "setup").toLowerCase();
  if (action === "show") {
    await showEmbodiment();
    return;
  }
  if (action !== "setup") {
    err("Usage: synapse embodiment [setup|show]");
    process.exit(2);
  }
  await setupEmbodiment(opts);
}

async function showEmbodiment(): Promise<void> {
  header("Robot drive setup");
  const local = readLocalEmbodimentPrefs();
  const cloud = await fetchRobotDetails();

  info("Local (configstore — used by synapse start motors and synapse up real):");
  dim(`  compute:       ${local.compute ?? "(not set — auto-detect on Tegra only)"}`);
  dim(`  motorBackend:  ${local.motorBackend ?? "(not set)"}`);
  dim(`  motorPins:     ${local.motorPins ?? "(backend defaults)"}`);
  dim(`  odomSource:    ${local.odomSource ?? "rtabmap_visual (default)"}`);
  dim(`  vioBackend:    ${local.vioBackend ?? "(not set)"}`);
  dim(`  cameraProfile: ${local.cameraProfile ?? "(not set)"}`);

  if (getApiToken() && getRobotId()) {
    info("Corebrum Cloud (when registered):");
    dim(`  compute:       ${cloud.compute ?? "(not on record)"}`);
    dim(`  motorBackend:  ${cloud.motorBackend ?? "(not on record)"}`);
  } else {
    warn("Not signed in to Corebrum Cloud — only local prefs apply.");
    dim("  Cloud: Set up / synapse login + synapse register to sync remote start_motors.");
  }
}

async function setupEmbodiment(opts: EmbodimentOptions): Promise<void> {
  header("Robot drive setup");
  info(
    "Pick compute and motor GPIO. Saved locally for synapse start motors and synapse up real.",
  );
  dim("Overrides: synapse start motors -b … or SYNAPSE_MOTOR_BACKEND.");

  const existing = readLocalEmbodimentPrefs();
  const suggested = suggestDefaults();

  let compute =
    opts.compute?.trim() ||
    existing.compute ||
    (opts.yes ? suggested.compute : undefined);

  if (!compute) {
    compute = await select({
      message: "Compute on this robot",
      choices: [...COMPUTE_CHOICES],
      default: suggested.compute,
    });
  }

  let backend: MotorBackend =
    (opts.backend && MOTOR_BACKENDS.includes(opts.backend as MotorBackend)
      ? (opts.backend as MotorBackend)
      : undefined) ||
    existing.motorBackend ||
    inferMotorBackendFromCompute(compute);

  if (!opts.backend && !opts.yes) {
    backend = await select({
      message: "Motor backend",
      choices: MOTOR_BACKENDS.map((b) => ({
        name: BACKEND_LABELS[b],
        value: b,
      })),
      default: backend,
    });
  }

  let pins =
    opts.pins?.trim() ||
    existing.motorPins ||
    DEFAULT_PINS[backend] ||
    "";

  if (backend !== "firmata" && !opts.pins && !opts.yes) {
    const raw = await input({
      message: "Motor GPIO pins (comma-separated)",
      default: pins || DEFAULT_PINS[backend] || "",
      validate: (v) => (v.trim() ? true : "Pin list is required for GPIO backends"),
    });
    pins = raw.trim();
  }

  let firmataDevice = opts.device?.trim();
  if (backend === "firmata" && !opts.yes && !firmataDevice) {
    const dev = await input({
      message: "Firmata serial device (empty = auto /dev/ttyACM0)",
      default: "",
    });
    firmataDevice = dev.trim() || undefined;
  }

  let odomSource: OdomSource = existing.odomSource ?? "rtabmap_visual";
  let vioBackend: VioBackend | undefined = existing.vioBackend;
  let cameraProfile: CameraProfile | undefined = existing.cameraProfile;

  if (!opts.yes) {
    odomSource = await select({
      message: "Primary odometry for mapping / Nav2",
      choices: [
        {
          name: "VIO on Jetson (Isaac cuVSLAM + IMU RealSense) — recommended on Orin/Thor",
          value: "vio" as OdomSource,
        },
        {
          name: "Wheel / motor /odom (--wheel-odom with mapping)",
          value: "wheel" as OdomSource,
        },
        {
          name: "RTAB-Map internal visual odometry (legacy default)",
          value: "rtabmap_visual" as OdomSource,
        },
      ],
      default: odomSource,
    });
    if (odomSource === "vio") {
      vioBackend = await select({
        message: "VIO backend (Jetson)",
        choices: VIO_BACKENDS.map((b) => ({
          name: b === "isaac_cuvslam" ? "Isaac ROS cuVSLAM" : "RealSense SDK (D585, future)",
          value: b,
        })),
        default: vioBackend ?? "isaac_cuvslam",
      });
      if (vioBackend === "realsense_sdk") {
        warn("RealSense SDK VIO is not wired yet. Use isaac_cuvslam on D455/D456 today.");
      }
      cameraProfile = await select({
        message: "RealSense camera profile",
        choices: CAMERA_PROFILES.map((c) => ({
          name: c === "d435" ? "D435 (no IMU — not valid for VIO)" : c.toUpperCase(),
          value: c,
        })),
        default: cameraProfile ?? "d455",
      });
      if (cameraProfile === "d435") {
        warn("D435 has no IMU. Pick d435i, d455, or d456 for VIO.");
      }
    }
  } else if (odomSource === "vio" && !vioBackend) {
    vioBackend = "isaac_cuvslam";
    cameraProfile = cameraProfile ?? "d455";
  }

  const save: Parameters<typeof setLocalEmbodimentPrefs>[0] = {
    compute,
    motorBackend: backend,
    motorPins: pins || undefined,
    odomSource,
    vioBackend: odomSource === "vio" ? vioBackend : undefined,
    cameraProfile: odomSource === "vio" ? cameraProfile : undefined,
  };
  if (backend === "firmata" && firmataDevice) {
    save.firmataDevice = firmataDevice;
  }
  setLocalEmbodimentPrefs(save);

  ok("Saved local drive setup.");
  dim(
    `  compute=${compute}  backend=${backend}  pins=${pins || "(default)"}  odom=${odomSource}`,
  );

  const canSync = Boolean(getApiToken());
  let doSync: boolean;
  if (opts.syncCloud === true) {
    doSync = true;
  } else if (opts.syncCloud === false) {
    doSync = false;
  } else if (!canSync || opts.yes) {
    doSync = false;
  } else {
    doSync = await confirm({
      message: "Update this robot on Corebrum Cloud (compute + motor backend)?",
      default: await isCloudRobotRegistered(),
    });
  }

  if (doSync) {
    if (!getApiToken()) {
      warn("No API token — run synapse login, then embodiment setup again.");
      return;
    }
    try {
      await patchCloudRobotEmbodiment({
        compute,
        motorBackend: backend,
        odomSource,
        vioBackend: odomSource === "vio" ? vioBackend : undefined,
        cameraProfile: odomSource === "vio" ? cameraProfile : undefined,
      });
      ok("Corebrum Cloud robot record updated.");
    } catch (e) {
      warn(e instanceof Error ? e.message : String(e));
      dim("Register with synapse register if this robot is not on your account yet.");
    }
  } else if (!canSync) {
    dim("Local-only mode: synapse login + synapse register when you want Cloud teleop.");
  }
}