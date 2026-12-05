# Project AGENTS.md (Robotics / Mechatronics Template)

> Copy this file to `<your-robot-project>/AGENTS.md` and fill in the real values.
> Delete any sections that do not apply.

## 1. Robot & System Overview
- **Robot type**: (e.g., 6-DOF arm / differential-drive AMR / quadruped / quadrotor)
- **Primary goal**:
- **Compute**: (e.g., Jetson Orin NX + STM32H7 MCU)
- **OS / Middleware**: (e.g., Ubuntu 24.04, ROS 2 Jazzy, `ros2_control`)

## 2. Hardware Source of Truth
- **Pinout & Wiring**: `<path/to/pinout.h or schematic.pdf>`
- **URDF / MJCF / CAD**: `<path/to/robot.urdf.xacro or scene.xml>`
- **Bus / Comms**: (e.g., CAN-FD 1 Mbps, motor IDs 1–6; IMU on SPI1 @ 1 kHz)
- **Safety Limits**:
  - Voltage / Current limit:
  - Joint position / velocity / torque limits:
  - E-stop & watchdog timeout:

## 3. Coordinate Frames & Conventions
- **Frame standard**: REP-103 (`X` forward, `Y` left, `Z` up), SI units
- **Quaternion order**: `(x, y, z, w)` in ROS / `(w, x, y, z)` in MuJoCo — convert explicitly at boundaries
- **TF tree**: `map -> odom -> base_link -> ...`

## 4. AI / Learning & Sim-to-Real Contract
- **Simulator**: (e.g., MuJoCo / Isaac Lab / Gazebo)
- **Policy architecture & runtime**: (e.g., Diffusion Policy / PPO, TensorRT FP16 @ 50 Hz)
- **Observation space**: (exact order, units, frame, normalization)
- **Action space**: (e.g., target joint position deltas in `rad`, clipped to `[-0.1, 0.1]`)
- **Safety wrapper**: (low-pass filter, torque/joint clamp, e-stop override)

## 5. Build, Test, Sim & Flash Commands
- **Build**: `colcon build --symlink-install` / `pio run` / `cmake --build build`
- **Test**: `pytest` / `ctest --test-dir build` / `check_urdf ...`
- **Simulate**: `<command>`
- **Flash (HARDWARE — confirm first)**: `<command>`
