# 0012. RealSense start publishes compressed color for Cloud teleop

Date: 2026-12-01
Status: Accepted

## Context

`synapse connect` and Corebrum Cloud teleop stream video from `/camera/camera/color/image_raw/compressed` through `comms.js`. `realsense2_camera` publishes raw `sensor_msgs/Image` on `.../image_raw` only. Without a JPEG publisher, presence and the WebRTC data channel work but the UI stays on “waiting for video stream”.

## Decision

- After a successful `synapse start realsense` or `synapse up real` camera launch (any profile with RGB except D421 depth-only), start `image_transport republish` from raw color to `.../image_raw/compressed`.
- `synapse stop realsense` and `stop_realsense_camera` stop that relay with the camera node.
- When `ros-<distro>-compressed-image-transport` is missing, print an install hint and continue without the relay.
- `synapse doctor` warns when a RealSense is detected but the compressed transport package is not installed.

## Consequences

Robots need the Ubuntu package on the ROS distro in use (e.g. `ros-jazzy-compressed-image-transport`). Relay logs go to `/tmp/synapse-camera-compress.log`. Operators who change `camera_namespace` can set `SYNAPSE_REALSENSE_COLOR_RAW_TOPIC` before start.