# TV Remote (PC -> Android TV / Vestel)

A desktop app to control an Android TV / Google TV, or a Vestel-based TV (Luxor and others), from your Windows PC over the local network.

## Requirements
- Windows 10/11
- Node.js 18+ (for running from source)
- TV and PC on the same network
- An Android TV / Google TV (Android TV Remote protocol), or a Vestel TV with SmartCenter

## Run
```
npm install
npm start
```

## Connecting
1. Turn on the TV.
2. Enter the TV's IP address and click **Connect**, or click the search button to scan your network and pick the TV from the list.
3. Android TV only, first time: a 6-character code (0-9, A-F) appears on the TV. Type it into the app.
4. The pairing is saved (encrypted with your Windows account), and the app reconnects to the last TV automatically on launch.

Vestel / Luxor TVs are detected automatically on port 56789 and need no pairing code. App shortcuts are hidden for them because SmartCenter cannot launch apps.

## Using the remote
- Hold a direction, volume or channel key to repeat it.
- The pin button in the title bar keeps the remote above other windows.
- **Keypad** shows the number and colour keys.

- **Details** (next to the connection status) opens the TV details panel.

### TV details and activity log
The panel lists what the app has learned about the connected TV and shows a live log of everything it does.

- From the TV itself (Android TV): manufacturer, model, Android version, remote-service version, power state, current app, volume range and audio output.
- From the connection: encryption in use and the TV's certificate, response time, MAC address, network name.
- From the network: which other control services the TV exposes (Google Cast, ADB debugging, AirPlay and others). If Google Cast is present, its name and firmware version are read too. A warning is shown if ADB debugging is switched on.
- **Copy report** puts all of it, plus the recent log, on the clipboard. **Open log file** shows `app.log` in Explorer.

The log records each connection step, every message the TV sends, and every key sent with its code and result. It never contains the pairing code or the pairing key. It is kept to about 1 MB, with the previous file saved as `app.log.1`.

| Keyboard | Remote key |
| --- | --- |
| Arrow keys | Up / Down / Left / Right |
| Enter | OK |
| Backspace or Esc | Back |
| H or Home | Home |
| + / - | Volume up / down |
| M | Mute |
| Page Up / Page Down | Channel up / down |
| Space | Play |
| 0-9 | Number keys |

## Troubleshooting
- If the scan finds nothing, check that the TV is on (not in deep standby) and on the same network as the PC. Only private home/office networks are scanned.
- If pairing fails or the code is wrong, click Connect again: the TV shows a new code each time.
- If the TV later forgets the pairing, the app starts a new pairing automatically.
- A log is kept at `app.log` in the app's data folder (under `%APPDATA%`).

- If the status shows "Reconnecting…", the TV has stopped answering (switched off, asleep, or off the network). The app reconnects by itself when it comes back.

## Build
```
npm install
npm run build
```
Produces `dist/TV-Remote-Setup-<version>.exe`, a per-user Windows installer (no administrator rights needed) that adds Start menu and desktop shortcuts and an uninstaller.

The installer is not code-signed, so Windows SmartScreen will warn "Windows protected your PC" the first time it is run; choose **More info -> Run anyway**. Removing that warning requires a paid code-signing certificate.

## Notes
- Vestel TVs accept remote commands from any device on the network without pairing; that is how SmartCenter works, not something this app can change.
- Vestel key codes come from community documentation and vary slightly between TV models, so an occasional key (Home, Menu, Settings) may behave differently on some sets.
- The app identifies itself to an Android TV as "TV Remote" on a "PC". The remote library would otherwise report this computer's real make and model; that lookup is switched off.
- The installed app and the from-source app share the same settings folder (`%APPDATA%\tv-remote-app`), so a TV paired in one is paired in the other. Only one of them can run at a time.
