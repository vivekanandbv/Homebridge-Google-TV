/* global process, console */
import { exec } from 'child_process';
import { promisify } from 'util';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const urls = {
  darwin: 'https://dl.google.com/android/repository/platform-tools-latest-darwin.zip',
  win32: 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip',
  linux: {
    arm: 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-arm.zip',
    arm64: 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-aarch64.zip',
    ia32: 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-i686.zip',
    x64: 'https://dl.google.com/android/repository/platform-tools-latest-linux.zip',
  },
};
function getDownloadUrl() {
  const platform = process.platform;
  if (platform === 'darwin' || platform === 'win32') {
    return urls[platform];
  }
  if (platform === 'linux') {
    const arch = process.arch;
    return urls.linux[arch] || urls.linux.x64;
  }
  return null;
}
async function isAdbWorking(cmd = 'adb') {
  try {
    const { stdout } = await execAsync(`"${cmd}" version`, { timeout: 3000 });
    // Guard against Bionic libc fdsan crash on Linux (AOSP v35/v36 static builds crash on daemon startup)
    if (process.platform === 'linux' && (stdout.includes('36.0.0') || stdout.includes('35.0.2'))) {
      try {
        await execAsync(`"${cmd}" start-server`, { timeout: 4000 });
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    try {
      await execAsync(`"${cmd}" --version`, { timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }
}
async function tryPackageManagers() {
  if (process.platform !== 'linux') {
    return false;
  }
  // 1. Check for Entware / opkg (Synology NAS native, QNAP, OpenWrt)
  if (fs.existsSync('/opt/bin/opkg') || fs.existsSync('/bin/opkg')) {
    try {
      console.log('Entware/opkg environment detected (e.g. Synology NAS native). Installing adb via opkg...');
      const opkgCmd = fs.existsSync('/opt/bin/opkg') ? '/opt/bin/opkg' : 'opkg';
      await execAsync(`${opkgCmd} update && ${opkgCmd} install adb`, { timeout: 60000 });
      if ((await isAdbWorking('/opt/bin/adb')) || (await isAdbWorking('adb'))) {
        console.log('ADB successfully installed via opkg.');
        return true;
      }
    } catch (e) {
      console.log('opkg install attempted:', e.message);
    }
  }
  // 2. Check for Alpine Linux (Docker container standard on Synology / Homebridge)
  if (fs.existsSync('/etc/alpine-release')) {
    try {
      console.log('Alpine Linux container detected. Attempting to install android-tools via apk...');
      try {
        await execAsync('sudo -n apk add --no-cache android-tools', { timeout: 30000 });
      } catch {
        await execAsync('apk add --no-cache android-tools', { timeout: 30000 });
      }
      if ((await isAdbWorking('adb')) || (await isAdbWorking('/usr/bin/adb'))) {
        console.log('ADB successfully installed via apk.');
        return true;
      }
    } catch (e) {
      console.log('apk install attempted:', e.message);
    }
  }
  // 3. Check for Debian / Ubuntu
  if (fs.existsSync('/etc/debian_version')) {
    try {
      console.log('Debian/Ubuntu container detected. Attempting to install adb via apt-get...');
      try {
        await execAsync(
          'sudo -n apt-get update -qq && (sudo -n apt-get install -y -qq adb || sudo -n apt-get install -y -qq android-tools-adb)',
          { timeout: 60000 },
        );
      } catch {
        await execAsync(
          'apt-get update -qq && (apt-get install -y -qq adb || apt-get install -y -qq android-tools-adb)',
          { timeout: 60000 },
        );
      }
      if ((await isAdbWorking('adb')) || (await isAdbWorking('/usr/bin/adb'))) {
        console.log('ADB successfully installed via apt-get.');
        return true;
      }
    } catch (e) {
      console.log('apt-get install attempted:', e.message);
    }
  }
  // 4. Check for Arch Linux
  if (fs.existsSync('/etc/arch-release')) {
    try {
      console.log('Arch Linux detected. Attempting to install android-tools via pacman...');
      try {
        await execAsync('sudo -n pacman -S --noconfirm android-tools', { timeout: 60000 });
      } catch {
        await execAsync('pacman -S --noconfirm android-tools', { timeout: 60000 });
      }
      if (await isAdbWorking('adb')) {
        console.log('ADB successfully installed via pacman.');
        return true;
      }
    } catch (e) {
      console.log('pacman install attempted:', e.message);
    }
  }
  return false;
}
async function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https.get(url, (response) => {
      if (response.statusCode === 302 || response.statusCode === 301) {
        downloadFile(response.headers.location, dest).then(resolve).catch(reject);
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      response.pipe(file);
      file.on('finish', () => {
        file.close(resolve);
      });
    }).on('error', (err) => {
      fs.unlink(dest, () => reject(err));
    });
  });
}
async function extractZip(zipPath, destDir) {
  if (process.platform === 'win32') {
    await execAsync(`powershell -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force"`);
    return;
  }
  // 1. Try unzip
  try {
    await execAsync(`unzip -o "${zipPath}" -d "${destDir}"`);
    return;
  } catch { /* try next */ }
  // 2. Try 7z
  try {
    await execAsync(`7z x -y "${zipPath}" -o"${destDir}"`);
    return;
  } catch { /* try next */ }
  // 3. Try python3 zipfile module
  try {
    await execAsync(`python3 -m zipfile -e "${zipPath}" "${destDir}"`);
    return;
  } catch { /* try next */ }
  // 4. Try python zipfile module
  try {
    await execAsync(`python -m zipfile -e "${zipPath}" "${destDir}"`);
    return;
  } catch { /* try next */ }
  throw new Error('No zip extraction utility found (unzip, 7z, or python required).');
}
async function install() {
  try {
    const binDir = path.join(__dirname, '..', 'bin');
    const platformToolsDir = path.join(binDir, 'platform-tools');
    const localAdb = path.join(platformToolsDir, process.platform === 'win32' ? 'adb.exe' : 'adb');
    // Purge obsolete/crashing 35.x/36.x builds if present
    if (fs.existsSync(localAdb)) {
      try {
        const { stdout } = await execAsync(`"${localAdb}" version`, { timeout: 3000 });
        if (stdout.includes('36.0.0') || stdout.includes('35.0.2')) {
          console.log('Detected incompatible platform-tools 35/36 with fdsan daemon crash. Removing...');
          fs.rmSync(platformToolsDir, { recursive: true, force: true });
        }
      } catch {
        fs.rmSync(platformToolsDir, { recursive: true, force: true });
      }
    }
    // Check if system ADB is already working in any standard path
    const candidatePaths = [
      'adb',
      '/opt/bin/adb',
      '/opt/sbin/adb',
      '/usr/syno/bin/adb',
      '/var/packages/android-tools/target/bin/adb',
      '/opt/homebrew/bin/adb',
      '/usr/local/bin/adb',
      '/usr/bin/adb',
      '/bin/adb',
    ];
    for (const p of candidatePaths) {
      if (await isAdbWorking(p)) {
        console.log(`Working ADB detected on system at ${p}. Skipping download.`);
        return;
      }
    }
    // Try container/system package managers on Linux first
    if (await tryPackageManagers()) {
      return;
    }
    const platform = process.platform;
    const url = getDownloadUrl();
    if (!url) {
      console.log(`Unsupported platform or architecture for automatic ADB download: ${platform} ${process.arch}. Skipping.`);
      return;
    }
    if (!fs.existsSync(binDir)) {
      fs.mkdirSync(binDir, { recursive: true });
    }
    const zipPath = path.join(binDir, 'platform-tools.zip');
    console.log(`Downloading ADB for ${platform} (${process.arch}) from ${url}...`);
    await downloadFile(url, zipPath);
    console.log('Download complete. Extracting files...');
    await extractZip(zipPath, binDir);
    const adbBinary = path.join(binDir, 'platform-tools', platform === 'win32' ? 'adb.exe' : 'adb');
    if (fs.existsSync(adbBinary) && platform !== 'win32') {
      try {
        fs.chmodSync(adbBinary, 0o755);
      } catch { /* ignore */ }
    }
    if (fs.existsSync(zipPath)) {
      try {
        fs.unlinkSync(zipPath);
      } catch { /* ignore */ }
    }
    if (await isAdbWorking(localAdb)) {
      console.log('ADB successfully installed locally in the plugin bin directory.');
    }
  } catch (error) {
    console.log('Automatic ADB postinstall step finished with note:', error.message);
  }
}
install();
