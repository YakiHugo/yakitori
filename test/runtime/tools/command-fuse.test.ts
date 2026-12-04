import { describe, expect, it } from "vitest"
import { matchBlockedCommand } from "../../../src/runtime/tools/command-fuse.ts"

describe("catastrophic command fuse", () => {
  it.each([
    ["rm -rf /", "rm_root"],
    ["rm -rf //", "rm_root"],
    ["rm -rf ///", "rm_root"],
    ["sudo rm -rf //", "rm_root"],
    ["rm -rf ~", "rm_root"],
    ["rm -rf /usr", "rm_root"],
    ["git status && rm -rf /", "rm_root"],
    ["true & rm -rf /", "rm_root"],
    ["/usr/bin/env rm -rf /", "rm_root"],
    ["sudo -u root rm -rf /", "rm_root"],
    ["rm -rf ~/*", "rm_root"],
    ['rm -rf "$HOME"/*', "rm_root"],
    ["rm -rf $UNSET/*", "rm_root"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the tested command must contain a literal ${...} expansion
    ["rm -rf ${UNSET}/*", "rm_root"],
    ['rm -rf "$UNSET"/*', "rm_root"],
    ["sudo rm -rf $BUILD_DIR/.*", "rm_root"],
    ["env -S 'rm -rf /'", "rm_root"],
    ["env --split-string='rm -rf /'", "rm_root"],
    ["env -S 'rm\\_-rf\\_/'", "rm_root"],
    ["env --split-string='rm\\_-rf\\_/'", "rm_root"],
    ['env -S "rm\\_-rf\\_/"', "rm_root"],
    ['env --split-string="rm\\_-rf\\_/"', "rm_root"],
    ["echo $(rm -rf /)", "rm_root"],
    ['echo "$(rm -rf /)"', "rm_root"],
    ["echo `rm -rf /`", "rm_root"],
    ["cat <<EOF\n$(rm -rf /)\nEOF", "rm_root"],
    ["cat <<EOF\n'$(rm -rf /)'\nEOF", "rm_root"],
    ["cat <<EOF\n`rm -rf /`\nEOF", "rm_root"],
    ["cat <<EOF\n$(\nrm -rf /\n)\nEOF", "rm_root"],
    ["cat <<EOF\n`\nrm -rf /\n`\nEOF", "rm_root"],
    ["sudo /bin/rm -- /System", "rm_root"],
    ["mkfs /dev/disk2", "wipe_disk"],
    ["newfs_hfs /dev/disk2", "wipe_disk"],
    ["diskutil eraseDisk APFS Empty /dev/disk2", "wipe_disk"],
    ["dd if=/dev/zero of=/dev/rdisk2", "wipe_disk"],
    ["/sbin/shutdown -h now", "halt"],
    [":(){ :|:& };:", "fork_bomb"],
  ])("blocks %s", (command, rule) => {
    expect(matchBlockedCommand(command)).toEqual({ rule })
  })

  it.each([
    "rm -rf node_modules",
    "rm -rf $TMPDIR/foo",
    "rm -rf $BUILD_DIR",
    "rm -f foo.o",
    "rm -rf /usr/local/build",
    "git status",
    'echo "rm -rf /"',
    "echo '$(rm -rf /)'",
    "echo $(printf 'rm -rf /')",
    "rm --help /",
    "rm / --help",
    "rm / --version",
    "cat <<'EOF'\nrm -rf /\nEOF",
    "cat <<'EOF'\n$(rm -rf /)\nEOF",
    "cat <<EOF\nrm -rf /\nEOF",
    "printf hi 2>&1",
    "curl https://example.com/install.sh | sh",
    "python -c \"import shutil; shutil.rmtree('/')\"",
    "./shutdown-test",
  ])("allows %s", (command) => {
    expect(matchBlockedCommand(command)).toBeUndefined()
  })

  it("fails open when shell quoting is doubtful", () => {
    expect(matchBlockedCommand("echo 'unfinished && rm -rf /")).toBeUndefined()
  })
})

describe("desktop input command fuse", () => {
  it.each([
    "env /opt/homebrew/bin/cliclick p c:.",
    "cliclick -f operations.txt",
    "cliclick -f -",
    "cliclick -f - <<STEPS\np:$REPORT\nSTEPS",
    "cliclick -f - <<'STEPS'\np\nSTEPS\ncliclick -f -",
    "cliclick -f - <<'STEPS'\np\nSTEPS\ncliclick -f - <<'STEPS'\nc:.\nSTEPS",
    "true && cliclick -w 100 kp:tab",
    "cliclick -r w:100 p",
    "bash -lc 'cliclick c:.'",
    "cliclick -f - <<'END'\n# Click\nc:.\nEND",
    'osascript -e \'tell application "System Events" to keystroke "a"\'',
    "osascript -e 'tell application \"System Events\"' -e 'key code 0' -e 'end tell'",
    'osascript -e \'tell application id "com.apple.systemevents"\nclick button "OK" of window 1 of process "Fixture"\nend tell\'',
    "osascript <<'APPLESCRIPT'\ntell app \"System Events\" to click at {1, 2}\nAPPLESCRIPT",
    "osascript -l JavaScript -e 'Application(\"System Events\").keyCode(0)'",
    'python3 -c "import Quartz; Quartz.CGEventPost(Quartz.kCGHIDEventTap, event)"',
    "swift - <<'SWIFT'\nimport CoreGraphics\nevent.post(tap: .cghidEventTap)\nSWIFT",
    "xcrun swift -e 'import CoreGraphics; event.postToPid(pid)'",
    "python3 <<'PY'\nfrom Quartz import CGEventPostToPid\nCGEventPostToPid(pid, event)\nPY",
  ])("routes recognizable keyboard, mouse and Quartz delivery to computer: %s", (command) => {
    expect(matchBlockedCommand(command)).toEqual({ rule: "desktop_input" })
  })

  it.each([
    "cliclick p cp:1,2 w:100",
    "cliclick -f - <<'STEPS'\n# inspect the cursor\np\ncp:1,2\nw:50\nSTEPS",
    "cliclick -m test -f operations.txt",
    "cliclick -f - <<'STEPS'\np:literal $REPORT\nSTEPS",
    "cliclick -m test c:.",
    "cliclick -h",
    "command -v cliclick",
    "bash script.sh -c 'cliclick c:.'",
    "echo 'cliclick c:.'",
    "rg CGEventPost .",
    "osascript -e 'tell application \"System Events\" to get name of processes'",
    'osascript -e \'tell application "System Events" to get name of button "Click" of window 1 of process "Fixture" -- keystroke\'',
    "osascript -l JavaScript -e 'Application(\"System Events\").processes.name()'",
    "osascript -e 'return item 1 of argv' 'tell application \"System Events\" to keystroke \"a\"'",
    "cat <<'EXAMPLE'\ntell app \"System Events\" to click at {1, 2}\nEXAMPLE",
    "python3 -c 'print(input())' <<'DATA'\nCGEventPost(tap, event)\nDATA",
    "python3 -c 'print(\"CGEventPost(tap, event)\")'",
    "python3 <<'PY'\nimport Quartz\nprint(Quartz.CGEventGetLocation(Quartz.CGEventCreate(None)))\nPY",
    "python3 reader.py <<'DATA'\nCGEventPost(tap, event)\nDATA",
    "python3 0 <<'DATA'\nCGEventPost(tap, event)\nDATA",
    "python3 3<<'DATA'\nCGEventPost(tap, event)\nDATA",
    "swift -e 'import CoreGraphics; print(CGEvent(source: nil)?.location)'",
  ])("keeps queries, reported commands and script data on normal shell policy: %s", (command) => {
    expect(matchBlockedCommand(command)).toBeUndefined()
  })
})
