/**
 * Sensor-pack graph helpers. A missing /brain/description means the local
 * RealSense driver path is unchanged.
 */
import { spawn } from "node:child_process";

export interface SensorPackDescription {
  schema?: string;
  model?: string;
  serial?: string;
  metric_depth?: boolean;
  depth_encoding?: string;
  streaming?: boolean;
  topics?: { color?: string; depth?: string };
}

const ROS_PREFIX =
  "source /etc/profile.d/corebrum-ros.sh 2>/dev/null || true; " +
  "if [ -n \"${ROS_DISTRO:-}\" ] && [ -f \"/opt/ros/${ROS_DISTRO}/setup.bash\" ]; then source \"/opt/ros/${ROS_DISTRO}/setup.bash\"; " +
  "elif [ -f /opt/ros/jazzy/setup.bash ]; then source /opt/ros/jazzy/setup.bash; " +
  "elif [ -f /opt/ros/humble/setup.bash ]; then source /opt/ros/humble/setup.bash; fi; ";

function parseDescription(stdout: string): SensorPackDescription | null {
  const text = stdout.trim();
  if (!text) return null;
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) return null;
  try {
    const doc = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as SensorPackDescription;
    if (!doc || typeof doc !== "object") return null;
    if (!doc.model && !doc.schema && !doc.topics) return null;
    return doc;
  } catch {
    return null;
  }
}

/**
 * Run a command and always settle.
 *
 * `ros2 topic echo` installs a signal handler, then blocks in rmw_zenoh.
 * SIGTERM never runs, so GNU `timeout` without `--kill-after` waits forever.
 * execa's timeout only signals the direct child and then waits for stdio to
 * close. The orphaned echo keeps that pipe, and `synapse connect` stays on
 * the prompt after "Robot connected." Kill the whole process group with
 * SIGKILL and resolve without waiting for the pipe.
 */
export function runBounded(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; exitCode: number | null; timedOut: boolean }> {
  const child = spawn(command, args, {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.unref();
  // Spawned stdout is a socket. Readable's type omits unref, which would keep the CLI alive.
  (child.stdout as { unref?: () => void } | null)?.unref?.();

  let stdout = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < 1_000_000) stdout += chunk;
  });

  const killGroup = () => {
    const pid = child.pid;
    if (!pid) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (exitCode: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      resolve({ stdout, exitCode, timedOut });
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(null, true);
    }, timeoutMs);
    child.once("close", (code) => finish(code, false));
    child.once("error", () => finish(null, false));
  });
}

export async function readSensorPack(timeoutMs = 4000): Promise<SensorPackDescription | null> {
  try {
    // SIGKILL one second after SIGTERM. The outer bound covers a missing `timeout`.
    const { stdout } = await runBounded(
      "bash",
      [
        "-lc",
        `${ROS_PREFIX} timeout -k 1s 2s ros2 topic echo --once /brain/description std_msgs/msg/String`,
      ],
      timeoutMs,
    );
    return parseDescription(stdout || "");
  } catch {
    return null;
  }
}

export async function publishPackCommand(action: "start" | "stop" | "restart"): Promise<boolean> {
  const data = JSON.stringify({ action }).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  try {
    const { exitCode } = await runBounded(
      "bash",
      [
        "-lc",
        `${ROS_PREFIX} timeout -k 1s 6s ros2 topic pub --once /brain/command std_msgs/msg/String "{data: \\"${data}\\"}"`,
      ],
      8000,
    );
    return exitCode === 0;
  } catch {
    return false;
  }
}

export async function publishFleetRecord(record: {
  hubEndpoints?: string[];
  wsEndpoint?: string | null;
}): Promise<void> {
  const data = JSON.stringify({
    hubEndpoints: record.hubEndpoints ?? [],
    wsEndpoint: record.wsEndpoint ?? null,
  })
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  try {
    await runBounded(
      "bash",
      [
        "-lc",
        `${ROS_PREFIX} timeout -k 1s 6s ros2 topic pub --once /corebrum/zenoh_fleet std_msgs/msg/String "{data: \\"${data}\\"}"`,
      ],
      8000,
    );
  } catch {
    /* the Avahi TXT is the first join path */
  }
}

export async function advertiseHub(endpoint?: string): Promise<void> {
  const args = endpoint ? [endpoint] : [];
  const sudo = await runBounded(
    "sudo",
    ["-n", "/usr/local/lib/corebrum/zenoh-advertise.sh", ...args],
    5000,
  );
  // Non-zero sudo is a finished attempt. Only a hang or a missing binary falls through.
  if (!sudo.timedOut && sudo.exitCode !== null) return;
  await runBounded("corebrum", ["zenoh", "advertise", ...args], 5000);
}
