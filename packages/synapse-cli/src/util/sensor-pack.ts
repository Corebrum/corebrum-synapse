/**
 * Sensor-pack graph helpers. A missing /brain/description means the local
 * RealSense driver path is unchanged.
 */
import { execa } from "execa";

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

export async function readSensorPack(timeoutMs = 4000): Promise<SensorPackDescription | null> {
  try {
    const { stdout } = await execa(
      "bash",
      ["-lc", `${ROS_PREFIX} timeout 2 ros2 topic echo --once /brain/description std_msgs/msg/String`],
      { reject: false, timeout: timeoutMs },
    );
    return parseDescription(stdout || "");
  } catch {
    return null;
  }
}

export async function publishPackCommand(action: "start" | "stop" | "restart"): Promise<boolean> {
  const data = JSON.stringify({ action }).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  try {
    const { exitCode } = await execa(
      "bash",
      [
        "-lc",
        `${ROS_PREFIX} ros2 topic pub --once /brain/command std_msgs/msg/String "{data: \\"${data}\\"}"`,
      ],
      { reject: false, timeout: 8000 },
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
    await execa(
      "bash",
      [
        "-lc",
        `${ROS_PREFIX} ros2 topic pub --once /corebrum/zenoh_fleet std_msgs/msg/String "{data: \\"${data}\\"}"`,
      ],
      { reject: false, timeout: 8000 },
    );
  } catch {
    /* the Avahi TXT is the first join path */
  }
}

export async function advertiseHub(endpoint?: string): Promise<void> {
  const args = endpoint ? [endpoint] : [];
  try {
    await execa("sudo", ["-n", "/usr/local/lib/corebrum/zenoh-advertise.sh", ...args], {
      reject: false,
      timeout: 5000,
    });
  } catch {
    try {
      await execa("corebrum", ["zenoh", "advertise", ...args], { reject: false, timeout: 5000 });
    } catch {
      /* advertisement is optional when Corebrum OS is not installed */
    }
  }
}
