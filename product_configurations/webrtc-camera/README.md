# WebRTC Camera

AWS Kinesis Video Streams WebRTC camera: H.264 video streamed to a browser
viewer over KVS signaling (video only on the ESP32-S3 by default;
`CONFIG_APP_WEBRTC_AUDIO` adds the Opus microphone track). Standalone — no
RainMaker.

Board: **ESP32-S3-EYE** — OV2640 on DVP, 8 MB flash, 8 MB octal PSRAM, native
Wi-Fi, console on USB-Serial-JTAG, and *software* H.264 at about 10 fps. Its
profile is `sdkconfig.defaults.esp32s3` in `code_blocks/frameworks/{vision,webrtc}/`.

Capture geometry is `device_types/camera`'s params — vision composes one at
1280×720 @ 30 by default. It is a request: on the S3-EYE the OV2640's
compiled-in 320×240 runs.

## The device's AWS identity

The camera signs in to AWS with an **AWS IoT certificate**: the IoT credential
provider exchanges it (mutual TLS) for short-lived credentials through a **role
alias**, and KVS signaling runs on those. Nothing is compiled in: the identity
is **device data** — the generated tree's `device_data.csv` lists it, the
platform's flash page asks for it and writes it into the `fctry` partition with
the firmware. On the console, `webrtc-setup` only asks for Wi-Fi and then says
whether the flashed identity is complete; `webrtc-status` shows where it is.

What you need on the AWS side, once:

```bash
aws iot describe-endpoint --endpoint-type iot:CredentialProvider   # the endpoint
aws iot create-thing --thing-name my-camera
aws iot create-keys-and-certificate --set-as-active \
    --certificate-pem-outfile cert.pem --private-key-outfile key.pem
aws iot attach-thing-principal --thing-name my-camera --principal <certificateArn>
# an IAM role the credential provider may assume (trust: credentials.iot.amazonaws.com)
# with kinesisvideo:DescribeSignalingChannel, CreateSignalingChannel,
# GetSignalingChannelEndpoint, GetIceServerConfig and ConnectAsMaster,
# on this camera's own channel only:
#   "Resource": "arn:aws:kinesisvideo:*:*:channel/${credentials-iot:ThingName}/*"
# The key is stored on the device unencrypted, so anyone who holds the camera
# can read it; scoped like this it reaches that one channel and nothing else.
aws iot create-role-alias --role-alias my-camera-role-alias --role-arn <roleArn>
# an IoT policy on the certificate allowing iot:AssumeRoleWithCertificate on the alias
```

Without the platform, fill the values into `device_data.csv` (the cert and key
rows take the PEM file paths) and write the partition yourself:

```bash
python $IDF_PATH/components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py \
    generate device_data.csv fctry.bin 0x6000
esptool.py -p <PORT> write_flash 0x660000 fctry.bin    # fctry in 8mb-camera (partitions.csv)
```

The channel defaults to the thing name and is created on first connect if the
role may create it. Watch it in the
[KVS WebRTC test page](https://awslabs.github.io/amazon-kinesis-video-streams-webrtc-sdk-js/examples/index.html)
as a **viewer** on that channel.

## The KVS SDK — `$KVS_SDK_PATH`

The KVS WebRTC port is not on the ESP Component Registry, so it is consumed as
local `path:` deps out of a git checkout. **`$KVS_SDK_PATH` must point at that
checkout before you run `idf.py`**. ZeroCode AI's build image bakes it at the pin
and exports it (never `git_clone` it into a product); CI images do the same.
Nothing in the firmware tree can set it for you: the component manager expands
`${KVS_SDK_PATH}` while resolving dependencies *inside* `project()`, before any
component's own `CMakeLists.txt`. Unset, the build stops at resolution with
`Environment variable KVS_SDK_PATH is not set`.

Building by hand, clone it **shallow** and populate the submodule:

```bash
git clone --depth 1 --shallow-submodules --recurse-submodules \
    https://github.com/espressif/esp-port-for-amazon-kvs-sdk
git -C esp-port-for-amazon-kvs-sdk submodule update --init --recursive --depth 1
export KVS_SDK_PATH=$PWD/esp-port-for-amazon-kvs-sdk
```

Shallow makes it ~175 MB rather than the 1.5 GB a full recursive clone costs.
Almost all of that difference is submodule history: the upstream KVS submodule
alone carries 890 MB of it for an 18 MB working tree. Keep the checkout outside
the build tree and it survives regenerating the product.

The submodule has to end up populated — `kvs_webrtc` and `app_webrtc` compile
sources straight out of it, and an empty or stale submodule is the most common
cause of a broken build, failing deep in the build rather than at resolution.

Two consequences of `--depth 1`. The clone is the tip of the default branch,
while the build is pinned to `KVS_SDK_REF` in `pins.env`: fetch that commit
(`git fetch --depth 1 origin <sha>`) and check it out.
And shallow submodules need the server to serve a fetch-by-SHA
(`uploadpack.allowAnySHA1InWant`) — GitHub does, a corporate mirror may not; drop
the depth flags there.

Note the KVS build applies `patches/*.patch` to its own submodule at CMake
configure time (`CONFIG_KVS_AUTO_APPLY_PATCHES`, default y), so `idf.py
reconfigure` mutates that checkout as a side effect. It needs a real `.git`; for
a vendored copy, pre-apply the patches and set the option to `n`.

## Build

```bash
. $IDF_PATH/export.sh              # also provides a pyyaml-equipped python3
npm run build
node scripts/generate.mjs webrtc-camera
cd _generated/webrtc-camera

idf.py set-target esp32s3
idf.py build
idf.py -p <PORT> flash monitor     # fctry written as above; then webrtc-setup for Wi-Fi
```

## Tuning capture

Capture geometry is the `device_types/camera` instance's `width` / `height` /
`fps` / `bitrate_kbps` params in `product.yml`. They are a REQUEST: the sensor's
compiled-in modes decide, falling back down a fixed list if the requested mode is
absent, and the boot log prints both the requested and the running numbers.

## Expected boot sequence

```
esp_psram: Found 8MB PSRAM device
app_webrtc_stream: webrtc: not configured — the AWS IoT identity is device data   <- not flashed
app_wifi_prov: connected, IP ...
esp_webrtc_time: Time sync completed
app_webrtc_stream: AWS credentials fetched (expire in 3600s)
app_webrtc_stream: Initializing KVS WebRTC (channel '...', region '...', 1280x720@30)
app_webrtc_stream: [KVS Event] WebRTC Initialized.
app_webrtc_stream: [KVS Event] Signaling Connected.
```

Then, when a viewer joins: `Received Offer` → `Sent Answer` → `Peer Connected` →
`Streaming Started`.

Console commands: `webrtc-setup`, `webrtc-wifi`, `webrtc-status`, `help`, `chip`, `heap`, `uptime`, `webrtc-offer <peer_id>`.

## Status and limits

- **Not hardware-validated.** Builds and links clean; camera
  bring-up, frame rate and PSRAM headroom under load are unverified.
- **Transmit only.** media_stream has no receive-path video player on the
  ESP32-S3.
- **BLE provisioning is off**; Wi-Fi is onboarded over the console.
- **Video only on the S3** by default (`CONFIG_APP_WEBRTC_AUDIO=n` in webrtc's S3
  profile): H.264 and Opus together starve CPU 1 past the task watchdog. Set
  `CONFIG_APP_WEBRTC_AUDIO: "y"` in `extra_sdkconfig` to try audio.
- CI builds it for esp32s3 (`ci_chips`) against the pinned KVS SDK
  (`KVS_SDK_REF` in `pins.env`); nothing in CI runs it on camera hardware.
