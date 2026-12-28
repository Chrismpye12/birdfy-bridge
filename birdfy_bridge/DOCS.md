# Birdfy Bridge

## Set up

1. In the Birdfy app, share the camera with a **second Birdfy account**. Using your main account here may sign your
   phone out of the Birdfy app.
2. If the camera has a *Video encoding* setting, choose **H.264**.
3. Enter the second account's email and password on the **Configuration** tab, and start the app.
4. Open the **Birdfy** page. It shows the Apple Home code, the Scrypted connection link and a picture of each camera.

Use Apple Home directly **or** through Scrypted, not both. For Scrypted, turn off the *Apple Home* option.

## Options

- **Apple Home**: offer the camera to Apple Home directly.
- **Video quality**: 720p suits a Raspberry Pi; 1080p needs a faster machine.
- **Only birds**: report motion only when Birdfy recognises a bird.
- **Check for visits every**: 30 to 900 seconds.
- **Longest live view**: live views stop after this time to save the camera's battery.

## If something doesn't work

The **Log** tab says what happened.

- *Birdfy did not accept this email and password*: correct them and restart the app.
- *This camera only streams over Agora*: photos and motion work, live view doesn't.
- *No picture arrived*: the camera is offline, or its battery is empty.
- *Home can't find the bridge*: the phone and Home Assistant must be on the same network.

The app uses ports 47128 (HomeKit), 47129 (video for Scrypted and dashboards) and 47130 (this page).
Backups of this app contain your Birdfy password and Apple Home pairing.
