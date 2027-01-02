---
name: solohost-release
description: "Use this skill when packaging, deploying, or validating an app for Pi SoloHost or Windows startup."
---

Keep the container unprivileged; do not mount docker.sock or add privileged/security_opt. Bind the app to 0.0.0.0 inside the container and preserve the expected container port 8080. Keep pi.ui.primary true and config_options.yml fields empty when no user inputs are required. Validate Docker/Compose and SoloHost metadata, Windows launcher paths, environment examples, persistence mounts, health checks, and final ZIP contents. Never claim deployment verified unless it was actually deployed and tested.
