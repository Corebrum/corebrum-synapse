#!/bin/bash
# Start Jetson VIO (Isaac cuVSLAM + RealSense stereo-inertial).
# Used by `synapse start vio`. Operator installs Isaac ROS; see corebrum-os jetson-vio.md.
#
# Environment:
#   ISAAC_ROS_WS          path to Isaac ROS workspace (install/setup.bash)
#   SYNAPSE_VIO_LOG       log file (default /tmp/synapse-vio.log)
#
# Usage: ./scripts/start_vio.sh [jazzy|humble]

set -euo pipefail

ROS_DISTRO="${1:-${ROS_DISTRO:-jazzy}}"
REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
VIO_LOG="${SYNAPSE_VIO_LOG:-/tmp/synapse-vio.log}"

if [[ ! -f "/opt/ros/${ROS_DISTRO}/setup.bash" ]]; then
  echo "ROS 2 ${ROS_DISTRO} is not installed at /opt/ros/${ROS_DISTRO}." >&2
  exit 1
fi

set +u
# shellcheck source=/dev/null
source "/opt/ros/${ROS_DISTRO}/setup.bash"
if [[ -f "$REPO_ROOT/ros2_ws/install/setup.bash" ]]; then
  # shellcheck source=/dev/null
  source "$REPO_ROOT/ros2_ws/install/setup.bash"
fi
set -u

ISAAC_WS="${ISAAC_ROS_WS:-}"
if [[ -z "$ISAAC_WS" ]]; then
  for candidate in \
    "$HOME/isaac_ros-dev" \
    "$HOME/workspaces/isaac_ros-dev" \
    "/opt/isaac_ros_ws"; do
    if [[ -f "$candidate/install/setup.bash" ]]; then
      ISAAC_WS="$candidate"
      break
    fi
  done
fi

if [[ -z "$ISAAC_WS" || ! -f "$ISAAC_WS/install/setup.bash" ]]; then
  echo "Isaac ROS workspace not found. Set ISAAC_ROS_WS to a colcon install with setup.bash." >&2
  echo "See corebrum-os docs/installation/jetson-vio.md" >&2
  exit 2
fi

set +u
# shellcheck source=/dev/null
source "$ISAAC_WS/install/setup.bash"
set -u

if ! ros2 pkg prefix isaac_ros_visual_slam >/dev/null 2>&1; then
  echo "isaac_ros_visual_slam is not in the sourced workspace ($ISAAC_WS)." >&2
  exit 2
fi

if pgrep -f '[i]saac_ros_visual_slam' >/dev/null 2>&1; then
  echo "VIO stack already running (isaac_ros_visual_slam)."
  exit 0
fi

# Stop teleop RealSense so mapping/VIO can own a stereo-inertial profile.
if pgrep -f '[r]ealsense2_camera_node' >/dev/null 2>&1; then
  pkill -f '[r]ealsense2_camera_node' >/dev/null 2>&1 || true
  pkill -f '[r]os2 launch realsense2_camera' >/dev/null 2>&1 || true
  sleep 1
fi

echo "==> Starting RealSense (IMU on) + Isaac Visual SLAM. Log: ${VIO_LOG}"

nohup bash -lc "
  set -e
  source \"/opt/ros/${ROS_DISTRO}/setup.bash\"
  [[ -f \"$REPO_ROOT/ros2_ws/install/setup.bash\" ]] && source \"$REPO_ROOT/ros2_ws/install/setup.bash\"
  source \"$ISAAC_WS/install/setup.bash\"
  ros2 launch realsense2_camera rs_launch.py \
    enable_gyro:=true enable_accel:=true unite_imu_method:=2 \
    enable_infra1:=true enable_infra2:=true \
    depth_module.depth_profile:=640x480x30 \
    depth_module.infra_profile:=640x480x30 >>\"$VIO_LOG\" 2>&1 &
  sleep 4
  ros2 launch isaac_ros_visual_slam isaac_ros_visual_slam_realsense.launch.py >>\"$VIO_LOG\" 2>&1
" >>"$VIO_LOG" 2>&1 &

echo "VIO launcher pid $! (log: ${VIO_LOG})"