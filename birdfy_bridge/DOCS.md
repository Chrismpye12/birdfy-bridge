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
- **Name the animal in Apple Home**: see below.
- **Video quality**: 720p suits a Raspberry Pi; 1080p needs a faster machine.
- **Only birds**: report motion only when Birdfy recognises a bird.
- **Check for visits every**: 30 to 900 seconds.
- **Longest live view**: live views stop after this time to save the camera's battery.

## The animal's name in Apple Home notifications

Apple writes these notifications itself, but it names the sensor that saw something. With this option on, each kind of
animal gets its own sensor, called "Blue Jay" or "Squirrel" for example. The sensors are part of the camera, so they
don't fill up your Home app.

1. Turn on **Name the animal in Apple Home** and restart the app. Animals from your recent visits are added to the camera.
2. In the Home app, open the camera's settings and find the sensors there. Turn on notifications for each animal. Apple
   requires this for each sensor, on each iPhone.
3. To avoid two notifications for one visit, turn them off for the camera's own motion. But if you keep them on, you
   also hear about new kinds of animals and birds that Birdfy can't name.

A new kind of animal gets its sensor on its first visit, so its notifications work from the second visit on. Turning
the option off removes the sensors from Apple Home. It works with the direct Apple Home connection, not through Scrypted.

## If something doesn't work

The **Log** tab says what happened.

- *Birdfy did not accept this email and password*: correct them and restart the app.
- *This camera only streams over Agora*: photos and motion work, live view doesn't.
- *No picture arrived*: the camera is offline, or its battery is empty.
- *Home can't find the bridge*: the phone and Home Assistant must be on the same network.

The app uses ports 47128 (HomeKit), 47129 (video for Scrypted and dashboards) and 47130 (this page).
Backups of this app contain your Birdfy password and Apple Home pairing.
