# Birdfy Bridge

Brings Birdfy (Netvue) bird feeder cameras into **Apple Home** and **Scrypted**. It runs as a Home Assistant app
(formerly "add-on"), so nothing else has to stay switched on.

- **Live view** on demand. The last bird photo shows, dimmed, while the camera wakes up.
- **Stills** from the latest visit, without waking the camera.
- **Motion** when Birdfy recognises a bird.
- **The animal's name** in Apple Home notifications, as an option (a sensor for each kind of animal, grouped with the camera).

> **Early version.** It has been tested against a simulated Birdfy cloud, not yet on every camera model. Birdfy has no
> public interface, so a change on their side can break it. Not affiliated with Birdfy, Netvue or Apple.

## 1. Install the Home Assistant app

You need Home Assistant OS (or another installation with the app store).

1. In Home Assistant, open **Settings > Apps > App store**, then **⋮ > Repositories**, and add
   `https://github.com/Chrismpye12/birdfy-bridge`
2. Install **Birdfy Bridge**. The first install builds it on your machine and takes a few minutes.
3. On the **Configuration** tab, enter your Birdfy email and password. Use a second Birdfy account that the camera is
   shared with; using your main account may sign your phone out.
4. Start the app and open its page (**Birdfy** in the sidebar once you turn on *Show in sidebar*).

## 2. Choose one way into Apple Home

**Directly.** Scan the code on the Birdfy page with the Home app. Done.

**Through Scrypted.** Turn off *Apple Home* in the app's configuration, or the camera appears twice. Then:

1. On a computer with Node.js 22, download this repository and run
   `./scrypted/install.sh homeassistant.local` (use your Scrypted server's address). Sign in with your Scrypted account.
2. In Scrypted, open the **Birdfy** plugin and paste the connection link from the Birdfy page.
3. Open the new camera and turn on the **HomeKit** extension.

Leave **prebuffering off** for this camera in Scrypted. It is off by default; turning it on keeps the camera awake and
empties its battery.

## Home Assistant dashboard

The Birdfy page lists a still and a stream address for each camera. Put them in Home Assistant's **Generic Camera**
integration. For bird statistics and species cards, see [ha-birdfy](https://github.com/adkulik/ha-birdfy), which works
alongside this.

## Limits

- No sound, and no HomeKit Secure Video recording.
- Some cameras stream only over a service called Agora (often the original Birdfy Feeder, `O32`). Those get photos and
  motion, but no live view.
- The camera must send H.264. If the Birdfy app has a *Video encoding* setting, choose H.264.
- Watching away from home needs an Apple home hub, as with any HomeKit camera.

## Without Home Assistant

`mac/install.sh` runs the same bridge on a Mac with Node.js 22 and ffmpeg. It works while that Mac is awake.
`mac/uninstall.sh` removes it.

## Security

The network address on port 47129 only answers with the access key that is part of the connection link. Treat the link
like a password. It travels unencrypted, so keep it on your home network, and don't forward the port.

## Credits

Based on the protocol work in [adkulik/ha-birdfy](https://github.com/adkulik/ha-birdfy). See [NOTICE.md](NOTICE.md).
