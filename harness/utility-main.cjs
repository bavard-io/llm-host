// Electron main for the G1 utilityProcess arm (spec 004 T009). Run with a plain Electron of the shell's version:
//   electron utility-main.cjs <dist/harness.js> --native-dir … --model … [--ctx N] [--gpu-layers N]
// Forks the harness in a utilityProcess, prints its JSON line, then a final line with the child's exit code, and quits.
const { app, utilityProcess } = require("electron");

app.disableHardwareAcceleration();
app.whenReady().then(() => {
  const [harness, ...rest] = process.argv.slice(process.argv.indexOf(__filename) + 1);
  let reported = false;
  const child = utilityProcess.fork(harness, [...rest, "--process-type", "electron-utility"], { stdio: "inherit" });
  child.on("message", (line) => {
    reported = true;
    process.stdout.write(line + "\n");
  });
  child.on("exit", (code) => {
    process.stdout.write(JSON.stringify({ processType: "electron-utility", exit: code, reported }) + "\n");
    app.exit(0); // main survived; the child's code is what G1 records
  });
});
