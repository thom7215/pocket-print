# Pocket Print

A small web app for printing on 57mm Bluetooth thermal "cat printers", the kind normally used with the **Funny Print** app.

Build a print from blocks (text, pictures, QR codes, lines, spacing), preview it dot for dot, and send it straight to the printer over Bluetooth.

## Pages

- `index.html`: start menu, pick **Printer** or **Token Printer**
- `printer.html`: pick **Text**, **Image** or **QR code**
- `make.html?type=text|image|qr`: settings, preview and print for that item
- `compose.html`: combine several items in one print
- `tokens.html`: Token Printer
- `life.html`: Game mode (life counter + voice token printing)

## Token Printer

`tokens.html` prints any Magic: The Gathering token. Search by name ("Treasure", "1/1 Soldier", "flying Spirit") or by the card that makes it, pick an art version, and print it as the full card image or a clean, readable layout, with as many copies as you need.

**Voice:** hold the mic button and say what you want: "three treasures", "two one-one soldiers", "a four four angel", or "tokens from Bitterblossom". Start with "print" ("print five two-two zombies") to print right away when the printer is connected. Uses Chrome's built-in speech recognition. Card data and images come from [Scryfall](https://scryfall.com); card images and text are ™ & © Wizards of the Coast. Shared printer code lives in `printer.js`.

## Game mode

`life.html` (the **Game mode** button in the Token Printer) is a life counter for 1–4 players with a starting life of your choice. Tap the right side of a counter to gain life, the left side to lose it, or hold to change it quickly; ⟳ turns a counter toward its player. Hold the mic in the middle and say a token: the matching cards pop up, swipe to browse, and tap **Print**. The gear holds game setup, the printer connection, and the default print settings for game mode. Life totals are kept if the page reloads, and the screen stays on during a game.

Shared code: `printer.js` (Bluetooth printing), `blocks.js` (drawing text, images and QR codes), `tokenkit.js` (Scryfall search, speech parsing, push-to-talk, token rendering).

## Use it

Open the GitHub Pages link in **Chrome on Android** (or Chrome/Edge on a computer), tap **Connect printer**, and choose your printer from the list. Close the Funny Print app first so it releases the printer.

Tip: in Chrome's ⋮ menu choose **Add to Home screen** to open it like an app.

> Web Bluetooth needs an `https://` page, so the file won't connect if opened straight from your phone's storage. iPhone browsers don't support Web Bluetooth (the Bluefy browser does).

## Reconnecting

Both apps remember the last printer. If it drops out (sleeps, goes out of range), they reconnect on their own. On opening the app, the Connect button becomes **Reconnect LX-D01**, so it's one tap. For a fully automatic reconnect on startup, turn on these two settings in `chrome://flags` (Chrome's `getDevices()` support is still behind them), restart Chrome, and connect once:

- **Experimental Web Platform features**
- **Use the new permissions backend for Web Bluetooth**

## Troubleshooting

- **Prints scrambled in small vertical strips:** tick *Fix scrambled prints* in settings.
- **Faint print:** raise *Darkness*. **Stalls or smudges:** lower it.
- **Stickers:** set 8–12 mm of blank paper after printing so the end clears the tear bar.
- **MXW-series printers** use a newer protocol that isn't supported yet.

## Supported printers

- **Funny Print LX family** (LX-D01, LX-D02, LX-D2 … LX-D09): service `ffe6`, with the printer's challenge handshake
- **Classic cat printers** (GB01/GB02/GB03, GT01, MX05/06/08…): service `ae30`
- **Generic ESC/POS** BLE printers (fallback)

If yours doesn't connect, open Printer settings → Printer details and copy what it lists.

## How it works

Everything is in `index.html`: no build step, no server. It speaks several reverse-engineered printer protocols, including the cat-printer one (service `0xAE30`, write characteristic `0xAE01`, packets framed `51 78 … CRC8 FF`, 384 dots per line), plus the Funny Print LX protocol documented by [Dejniel/TiMini-Print](https://github.com/Dejniel/TiMini-Print) (Apache-2.0). Thanks also to the [rbaron/catprinter](https://github.com/rbaron/catprinter) and [NaitLee/Cat-Printer](https://github.com/NaitLee/Cat-Printer) projects.
