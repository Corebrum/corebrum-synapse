# Jetson reference embodiment — Tier D1-ref (VIO odom)

Master checklist: [corebrum-os `jetson-vio-cross-repo.md`](https://github.com/Corebrum/corebrum-os/blob/master/docs/acceptance/jetson-vio-cross-repo.md).

**Hardware:** Jetson AGX Orin or Thor + RealSense D455/D456 (IMU on).

## Setup

```bash
synapse embodiment setup   # odomSource=vio, vioBackend=isaac_cuvslam, cameraProfile=d455|d456
sudo corebrum install ros --mapping
sudo corebrum install ros --vio
# Install Isaac ROS per corebrum-os docs/installation/jetson-vio.md
export ISAAC_ROS_WS=~/isaac_ros-dev   # when needed
```

## Procedure

1. `synapse start vio` — wait until `/odom` publishes.
2. `synapse start motors` — must **not** add conflicting `odom → base_link` from wheel dead-reckon.
3. `ros2 topic hz /odom` — stable for ≥ 10 minutes while the base is moved by hand (wheels off ground) and driven slowly.
4. `ros2 run tf2_tools view_frames` — exactly one `odom` → `base_link` publisher.
5. With wheels on the floor, command short forward motion; compare VIO displacement to a tape measure (within rough tolerance).

## Pass criteria

- D1 items in the cross-repo checklist marked **pass** with date and host model.
- `synapse doctor` shows no duplicate odom TF warning.

## Fail actions

- IMU rate too low: raise RealSense IMU FPS in launch; confirm USB3.
- Isaac missing: set `ISAAC_ROS_WS`; see jetson-vio.md.