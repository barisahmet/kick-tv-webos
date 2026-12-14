# Kick TV (Unofficial) for LG and Samsung TVs

Watch Kick livestreams on an LG (webOS) or Samsung (Tizen) TV. It opens on your
last stream and keeps your channels in a sidebar. No sign-in. You get live status, viewer counts,
pinning, a live channel browser with categories, past videos (VODs) with chat
replay, an optional read-only chat overlay with real Kick and
7TV emotes and badges, quality options, low latency, raid follow, a sleep timer,
and auto-advance to the next live channel.

This is an unofficial personal project. It is not affiliated with or endorsed by
Kick, and it reads Kick's public web endpoints, so it can break if Kick changes
something. Use it at your own risk.

## Screenshots

<table>
<tr>
<td width="50%"><img src="screenshots/player-chat.png" alt="Player with the live chat overlay"></td>
<td width="50%"><img src="screenshots/browse.png" alt="Live channel browser"></td>
</tr>
<tr>
<td align="center">Player with the read-only live chat overlay</td>
<td align="center">Browse everything live, by language or category</td>
</tr>
<tr>
<td width="50%"><img src="screenshots/sidebar.png" alt="Followed channels sidebar"></td>
<td width="50%"><img src="screenshots/settings.png" alt="Settings menu"></td>
</tr>
<tr>
<td align="center">Your channels, live ones first, with pins</td>
<td align="center">Settings: chat, low latency, auto-advance, dim and more</td>
</tr>
</table>

The video looks black in these shots because the TV draws the stream on a
hardware layer that screen captures cannot grab. On the TV it plays normally
behind the interface.

## Install on an LG TV (webOS)

LG does not allow apps like this in the Content Store, so you sideload it in
Developer Mode.

### 1. Turn on Developer Mode

1. Make a free account at https://developer.lge.com. You sign in with it on the
   TV too.
2. On the TV, install "Developer Mode" from the Content Store, open it, and sign
   in.
3. Turn on Dev Mode Status and let the TV restart.
4. Open Developer Mode again. Note the TV's IP address, and turn on Key Server to
   get a short passphrase.

Developer Mode turns off after about 50 hours. Turn on auto renew if you want it
to stay on. If it expires, your sideloaded apps disappear, so just enable it
again and reinstall.

### 2. Install the app

The easy way, no command line: download the latest `.ipk` from the
[Releases](../../releases) page and install it with
[webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop), a point
and click tool. Add your TV with its IP and passphrase from step 1, then install
the file.

Prefer the command line, or want to build it yourself? You need Node.js and the
webOS CLI:

```
npm install -g @webos-tools/cli
ares-setup-device --add tv --info "host=YOUR_TV_IP" --info "port=9922" --info "username=prisoner"
ares-package ./app ./services/com.barisahmet.kicktv.service -o .
ares-install --device tv com.barisahmet.kicktv_1.0.0_all.ipk
```

Launch it from the TV home screen, or with
`ares-launch --device tv com.barisahmet.kicktv`.

If the install fails with `isDate is not a function`, that is a known bug in the
webOS CLI on recent Node.js versions, not your setup. Either use webOS Dev
Manager instead, or preload a tiny shim:

```
// shim.js
const util = require('util');
if (!util.isDate) util.isDate = (d) => Object.prototype.toString.call(d) === '[object Date]';
```

```
NODE_OPTIONS="--require ./shim.js" ares-install --device tv com.barisahmet.kicktv_1.0.0_all.ipk
```

## Install on a Samsung TV (Tizen)

Samsung only installs packages signed with a certificate made for your own TV, so
there is no ready-made file in Releases. You build and sign it once with Samsung's
free tools. Tested on a Tizen 9 TV; older Samsung models may work but are untested.

### 1. Turn on Developer Mode

1. On the TV, open Smart Hub, go to **Apps**, then **App Settings** (on some models
   just stay on the Apps screen).
2. Type `12345` with the remote or the on-screen number pad.
3. Turn **Developer mode** on, enter your computer's IP address (not the TV's), and
   select OK.
4. Restart the TV: hold the power button until it turns off and on again.

The TV and the computer must be on the same network. Guest Wi-Fi networks usually
keep devices apart, and then the computer cannot reach the TV.

### 2. Get Samsung's tools and a certificate

1. Download the Tizen Studio CLI installer for your system (`web-cli_...`) from
   https://download.tizen.org/sdk/Installer/ (the newest `tizen-studio_*` folder) and
   run it with `--accept-license ~/tizen-studio`. On an Apple Silicon Mac the tools
   need Rosetta: `softwareupdate --install-rosetta --agree-to-license`.
2. Add the Samsung TV parts:

   ```
   ~/tizen-studio/package-manager/package-manager-cli.bin install --accept-license \
     Certificate-Manager cert-add-on TV-SAMSUNG-Extension-Tools TV-SAMSUNG-Public-WebAppDevelopment
   ```

3. Connect to the TV: `~/tizen-studio/tools/sdb connect YOUR_TV_IP`
4. Open `~/tizen-studio/tools/certificate-manager`, press **+**, choose **Samsung**,
   then **TV**. Name the profile (for example `kicktv`), create a new author
   certificate, sign in with your Samsung account, and create a new distributor
   certificate. Your TV's ID (DUID) is filled in while the TV is connected.

### 3. Build and install

```
sh platforms/tizen/build.sh kicktv
~/tizen-studio/tools/ide/bin/tizen install -s YOUR_TV_IP:26101 -n KickTV.wgt -- "$PWD/dist"
```

Kick TV then shows up with your other apps.

## Using it

- First launch has no channels. Add one by its Kick name and it shows up in the
  list.
- After that it opens on your last channel if it is live.
- Move the pointer or press left or right to open the channel list. It hides
  again after a few seconds. Samsung remotes have no pointer; use the arrow keys
  and OK.
- The live info bar shows the playing resolution and how far behind live you are
  when the player can measure it. If playback drifts more than 12 seconds behind,
  press OK to catch up. Visible alerts and timeline controls keep their usual
  OK actions. After a deliberate rewind, OK reopens the timeline.
- The colour buttons below are the remote's red, green, yellow and blue keys. A
  Samsung Smart Remote without them can usually show them on screen with its 123
  button.
- Click a live channel to watch. Hover one for the pin and remove buttons.
  Pinned channels sit at the top while they are live.
- Click an offline channel, or press the yellow button while watching, to see
  that channel's past videos (VODs).
- The green button toggles live chat. Chat starts off for new streamers;
  enabling it affects only that streamer. Drag anywhere in chat to move it,
  or any corner to resize it. Release near the left or right edge to dock
  along that whole side; drag away to float again. Each channel remembers
  every chat option, plus its size, position, and docking. A vertical Settings/Close bar sits beside chat and hides with
  the scrollbar when the pointer leaves. Messages use the full box height.
- Scroll inside chat to read earlier messages; **Jump to live** resumes following
  new messages. Chat also returns to live five seconds after the pointer leaves;
  returning before then keeps your place. The latest 160 messages stay without fading. Chat options include
  black or white backgrounds with a transparency slider, text, filters, a layout reset,
  and a message delay slider from Off to 60 seconds to match the video. **Separate chat** fits
  the stream beside a docked chat; drag the inside edge to adjust its width.
  **Resize preview** shows an outline while dragging and applies the video size
  on release. This choice is saved for the streamer too.
  The sidebar's refresh icon refreshes channels.
- Chat opens with the room's recent messages and shows 7TV emotes as images.
  Messages a moderator deletes, and those of a banned chatter, leave the window.
  The pinned message, and a poll while one runs, stay above the messages;
  subscriptions, gifted subs and incoming raids appear as single lines. **Event
  messages** and **Pinned message** in the chat options turn those off.
- A past video replays the chat from its stream, in step with the picture; the
  green button toggles it there too.
- When a streamer ends by raiding another channel, a countdown offers to follow.
  **Stay**, or Back, keeps the current stream. **Follow raids** in Settings
  turns this off.
- **Sleep timer** in Settings stops playback and darkens the screen after 15
  minutes to 3 hours. A warning shows for the last minute; any button then keeps
  the stream on.
- The blue button opens the live channel browser. Inside it, the yellow button
  (or the Categories button) lets you browse by category.
- The gear at the bottom right, or the red button, opens Settings: chat, low
  latency, auto-advance, dimming, alerts, and interface options. Quality has its
  own player button. **Auto** adapts without a user limit by default. Pick
  **Auto up to 720p** (or another available height) to keep adaptive playback
  under a saved limit across channels and past videos. If every resolution
  exceeds the limit, the player uses the lowest available one.
  **Big UI** offers larger labels without scaling the video.
  On/off and two-choice settings use switches. Select the Live chat, Dim, or
  Blocked categories label to open its options.
  Other choices use pill selectors; alert duration and the burn-in timeout use
  sliders. The remote wheel scrolls menus; the D-pad moves focus and adjusts values.
- Browse, Categories, and Past videos keep only nearby cards and artwork mounted.
  Recent category and VOD lists reopen from a bounded cache while refreshing.
  With menus closed, directory polling slows to two minutes; live alerts may
  arrive later. During a VOD with alerts off, directory polling stops.
- Press Back once for an exit prompt, Back again to close.

Your channels are saved on the TV only. The public build ships with none.

## How it works

A webOS page cannot call kick.com directly, and Kick blocks the TV's default
requests. So the app includes a small background service that fetches Kick's
data for it and hands the stream to the TV's player. It is bundled in the same
package, nothing to set up.

On Samsung the same service runs as a Tizen web service. There the app may also
ask kick.com itself, which it does while the service is starting. The app
detects which TV it is on (`app/js/platform.js`); everything else is shared.

## Local checks

These checks use synthetic channels and storage. They do not connect to a TV.

```
node --test tests/runtime.test.js tests/service.test.js
node tests/run-browser.js
```

The browser runner uses a new headless Chrome profile, blocks external requests,
and prints a temporary directory containing results and screenshots. Set
`CHROME_PATH` if Chrome is installed somewhere other than the default macOS path.

## License

MIT, see LICENSE. The license covers this project's original source code only. It
does not grant any rights to third-party trademarks (see the note at the top) or to
bundled third-party software: the app bundles hls.js, which has its own license (see
THIRD_PARTY_LICENSES.md).
