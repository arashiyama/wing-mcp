# WING MCP

An MCP server that lets Claude read and change the settings of a Behringer WING console over the network. One file, no dependencies; needs Node 18 or later.

## Use

```sh
claude mcp add --scope user wing -- node /path/to/wing-mcp/server.js
```

The server finds the console by broadcast on the local network. Set `WING_HOST` to its IP address to skip that, and `WING_READONLY=1` to refuse every change.

## Tools

| Tool | What it does |
|---|---|
| `wing_info` | Console name, model, IP address and firmware |
| `wing_get` | Read parameters or branches by path, e.g. `/ch/1/fdr` |
| `wing_tree` | Read a whole branch as nested JSON |
| `wing_strips` | Name, mute, fader, source and main assignments for channels, aux, buses, mains, matrices or DCAs |
| `wing_outputs` | What is routed to each output of a group (USB, LCL, AES50 and so on) |
| `wing_pitch` | Strongest frequencies on one USB input, with nearest note and cents off |
| `midi_ports` | MIDI sources and destinations this Mac can see |
| `midi_listen` | Summary of MIDI arriving at this Mac over a few seconds |
| `midi_send` | All-notes-off, or one test note, to a MIDI destination |
| `rtpmidi_sessions` | Network MIDI sessions on the local network, such as a mioXL's ports |
| `rtpmidi_send` | Join one network MIDI session to send all-notes-off or a test note, or to listen |
| `wing_aes50` | Health of the AES50 stagebox links: device, status and error counts; can reset the counters |
| `wing_levels` | Audio level arriving at this Mac on each of the WING's USB inputs, in dBFS |
| `wing_set` | Change parameters; returns the value before and after |

## Limits

- It uses the console's OSC interface (UDP port 2223), which carries settings but not meters. `wing_levels` fills part of that gap by measuring what the WING sends the Mac over USB. It only covers sources routed to a USB output, and only on a Mac with the console connected by USB. The audio and MIDI tools are small Swift programs (`meter.swift`, `pitch.swift`, `midi.swift`) that the server compiles on first use, which needs the Xcode command-line tools, and macOS must allow the program running the server to use the microphone.
- It polls on request; it does not watch for changes made at the console.
- `wing_set` acts on the live console immediately.
- Test notes from `midi_send` and `rtpmidi_send` make real sound on whatever is listening.
- The MIDI tools see and reach only what this Mac can. Traffic that a hardware MIDI router passes between other devices is invisible to them.

## License

MIT. See [LICENSE](LICENSE).

## Support

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/W5D52C410W)
