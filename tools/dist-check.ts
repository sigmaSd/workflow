// Before `vp run dist` packages anything on Linux: what the .rpm needs on this machine, said plainly —
// electron-builder would otherwise fail a minute in, on a line from deep inside its packaging tool (fpm, which
// brings its own Ruby). The AppImage needs none of it (`vp run install-app` builds only that). As hifz's.

import { execFile } from "node:child_process";

/** `cmd args` runs and succeeds: false also when it isn't installed. */
const works = (cmd: string, args: string[]) =>
  new Promise<boolean>((resolve) => execFile(cmd, args, (error) => resolve(!error)));

/** The shared library `soname` is known to the system's loader; null when that can't be told. */
const hasLibrary = (soname: string) =>
  new Promise<boolean | null>((resolve) =>
    execFile("ldconfig", ["-p"], (error, stdout) =>
      resolve(error ? null : stdout.split("\n").some((line) => line.trim().startsWith(`${soname} `))),
    ),
  );

if (process.platform === "linux") {
  const missing: string[] = [];
  if (!(await works("rpmbuild", ["--version"]))) missing.push("rpm-build");
  // fpm's Ruby is linked against the old libcrypt.so.1, which Fedora keeps in libxcrypt-compat
  if ((await hasLibrary("libcrypt.so.1")) === false) missing.push("libxcrypt-compat");
  if (missing.length) {
    console.error(`The .rpm can't be built here: ${missing.join(" and ")} missing.
  sudo dnf install ${missing.join(" ")}
then \`vp run dist\` again. (To install Workflow on this computer, \`vp run install-app\` is enough: the AppImage needs neither.)`);
    process.exit(1);
  }
}
