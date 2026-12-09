# WING MCP

An MCP server that lets Claude read and change the settings of a Behringer WING console over the network. It is read-only until you switch writes on, and it logs every change. One file, no dependencies; needs Node 18 or later.

## Use

```sh
claude mcp add --scope user wing -- node /path/to/wing-mcp/server.js
```

The server finds the console by broadcast on the local network. Set `WING_HOST` to its IP address to skip that.

## Read-only by default

The server refuses changes to the console and test notes unless you switch writes on. The switch is a file:

```sh
touch ~/.wing-write   # allow changes for the next 60 minutes
rm ~/.wing-write      # back to read-only now
```

The file is checked on every write, so this takes effect at once, with no restart. Write access lapses 60 minutes after the file was last touched; run `touch` again to renew it, or set `WING_WRITE_MINUTES` for a different window. All-notes-off (panic) always works, so stuck notes can be silenced in either mode.

`wing_info` reports the current mode (`read_only`) and, while the file is valid, the minutes left.

The switch is yours: the server tells the assistant to ask you and never to create the file itself. It guards against accidents, not against a determined process, since anything that can write to your home folder can create the file.

Upgrading from 1.x: the server used to allow changes unless `WING_READONLY=1` was set. From 2.0 it refuses them until you run `touch ~/.wing-write` or set `WING_WRITE=1`.

## Settings

All are optional environment variables, read when the server starts.

| Variable | Effect |
|---|---|
| `WING_HOST` | Console IP address; skips discovery by broadcast |
| `WING_WRITE=1` | Allows changes for as long as the server runs, without the file and without expiry |
| `WING_READONLY=1` | Forces read-only whatever else is set, file included |
| `WING_WRITE_MINUTES` | How long `~/.wing-write` stays valid after it was last touched; default 60 |

Pass them when adding the server, for example:

```sh
claude mcp add --scope user wing -e WING_HOST=192.168.1.50 -- node /path/to/wing-mcp/server.js
```

## Audit log

Every change, test note, all-notes-off and refused attempt is appended to `~/.wing-audit.log`, one JSON object per line. A `wing_set` entry holds the time, the path, and the value before, requested and after:

```json
{"time":"2026-12-09T19:04:11.512Z","tool":"wing_set","path":"/ch/1/fdr","before":-10,"requested":-6,"now":-6}
```

Refused attempts carry `"refused"` with the reason: `off` (no file), `expired` or `forced` (`WING_READONLY=1`). A send or change that failed carries `"error"` with the message, so the log never shows something as done that was not.

The log is never trimmed or rotated; delete or archive it when you like. If it cannot be written, the operation still goes ahead, so a full disk cannot block the console.

## Tools

| Tool | What it does |
|---|---|
| `wing_info` | Console name, model, IP address and firmware, and whether writes are on |
| `wing_get` | Read parameters or branches by path, e.g. `/ch/1/fdr` |
| `wing_tree` | Read a whole branch as nested JSON |
| `wing_strips` | Name, mute, fader, source and main assignments for channels, aux, buses, mains, matrices or DCAs |
| `wing_outputs` | What is routed to each output of a group (USB, LCL, AES50 and so on) |
| `wing_pitch` | Strongest frequencies on one USB input, with nearest note and cents off |
| `midi_ports` | MIDI sources and destinations this Mac can see |
| `midi_listen` | Summary of MIDI arriving at this Mac over a few seconds |
| `midi_send` | All-notes-off, or one test note, to a MIDI destination; the note needs writes on |
| `rtpmidi_sessions` | Network MIDI sessions on the local network, such as a mioXL's ports |
| `rtpmidi_send` | Join one network MIDI session to send all-notes-off or a test note, or to listen; the note needs writes on |
| `wing_aes50` | Health of the AES50 stagebox links: device, status and error counts; can reset the counters with writes on |
| `wing_levels` | Audio level arriving at this Mac on each of the WING's USB inputs, in dBFS |
| `wing_set` | Change parameters; returns the value before and after; needs writes on |

## Limits

- It uses the console's OSC interface (UDP port 2223), which carries settings but not meters. `wing_levels` fills part of that gap by measuring what the WING sends the Mac over USB. It only covers sources routed to a USB output, and only on a Mac with the console connected by USB. The audio and MIDI tools are small Swift programs (`meter.swift`, `pitch.swift`, `midi.swift`) that the server compiles on first use, which needs the Xcode command-line tools, and macOS must allow the program running the server to use the microphone.
- It polls on request; it does not watch for changes made at the console.
- With writes on, `wing_set` acts on the live console immediately.
- Test notes from `midi_send` and `rtpmidi_send` make real sound on whatever is listening.
- The MIDI tools see and reach only what this Mac can. Traffic that a hardware MIDI router passes between other devices is invisible to them.

## License

MIT. See [LICENSE](LICENSE).

## Support

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/W5D52C410W)
