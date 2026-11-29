import { exec } from 'child_process';
import { promisify } from 'util';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const urls: Record<string, string> = {
  darwin: 'https://dl.google.com/android/repository/platform-tools-latest-darwin.zip',
  win32: 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip',
};

const linuxUrls: Record<string, string> = {
  arm: 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-arm.zip',
  arm64: 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-aarch64.zip',
  ia32: 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-i686.zip',
  x64: 'https://dl.google.com/android/repository/platform-tools-latest-linux.zip',
};

export function getDownloadUrl(): string | null {
  const platform = process.platform;
  if (platform === 'darwin' || platform === 'win32') {
    return urls[platform] || null;
  }
  if (platform === 'linux') {
    const arch = process.arch;
    return linuxUrls[arch] || linuxUrls.x64;
  }
  return null;
}

export function getLocalAdbPath(): string {
  return path.join(
    __dirname,
    '..',
    '..',
    'bin',
    'platform-tools',
    process.platform === 'win32' ? 'adb.exe' : 'adb',
  );
}

export async function isAdbExecutable(cmdPath: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`"${cmdPath}" version`, { timeout: 3000 });
    // Guard against Bionic libc fdsan crash on Linux (AOSP v35/v36 static builds crash on daemon startup)
    if (process.platform === 'linux' && (stdout.includes('36.0.0') || stdout.includes('35.0.2'))) {
      try {
        await execAsync(`"${cmdPath}" start-server`, { timeout: 4000 });
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    try {
      await execAsync(`"${cmdPath}" --version`, { timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }
}

export async function tryContainerPackageInstall(log: (msg: string, isError?: boolean) => void): Promise<boolean> {
  if (process.platform !== 'linux') {
    return false;
  }

  // 1. Check for Entware / opkg (Synology DSM native, QNAP, OpenWrt)
  if (fs.existsSync('/opt/bin/opkg') || fs.existsSync('/bin/opkg')) {
    try {
      log('Detected Entware/opkg environment (e.g. Synology NAS native). Installing adb via opkg...');
      const opkgCmd = fs.existsSync('/opt/bin/opkg') ? '/opt/bin/opkg' : 'opkg';
      await execAsync(`${opkgCmd} update && ${opkgCmd} install adb`, { timeout: 60000 });
      if ((await isAdbExecutable('/opt/bin/adb')) || (await isAdbExecutable('adb'))) {
        log('Successfully installed adb via opkg.');
        return true;
      }
    } catch (e: unknown) {
      log(`opkg install attempt failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 2. Check Alpine Linux (Docker container standard on Synology DSM)
  if (fs.existsSync('/etc/alpine-release')) {
    try {
      log('Detected Alpine Linux container. Installing android-tools via apk...');
      try {
        await execAsync('sudo -n apk add --no-cache android-tools', { timeout: 30000 });
      } catch {
        await execAsync('apk add --no-cache android-tools', { timeout: 30000 });
      }
      if ((await isAdbExecutable('adb')) || (await isAdbExecutable('/usr/bin/adb'))) {
        log('Successfully installed android-tools (ADB) via apk.');
        return true;
      }
    } catch (e: unknown) {
      log(`apk install attempt failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 3. Check Debian / Ubuntu
  if (fs.existsSync('/etc/debian_version')) {
    try {
      log('Detected Debian/Ubuntu container. Installing adb via apt-get...');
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
      if ((await isAdbExecutable('adb')) || (await isAdbExecutable('/usr/bin/adb'))) {
        log('Successfully installed adb via apt-get.');
        return true;
      }
    } catch (e: unknown) {
      log(`apt-get install attempt failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4. Check Arch Linux
  if (fs.existsSync('/etc/arch-release')) {
    try {
      log('Detected Arch Linux. Installing android-tools via pacman...');
      try {
        await execAsync('sudo -n pacman -S --noconfirm android-tools', { timeout: 60000 });
      } catch {
        await execAsync('pacman -S --noconfirm android-tools', { timeout: 60000 });
      }
      if (await isAdbExecutable('adb')) {
        log('Successfully installed android-tools via pacman.');
        return true;
      }
    } catch (e: unknown) {
      log(`pacman install attempt failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return false;
}

async function downloadFile(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let file: fs.WriteStream;
    try {
      file = fs.createWriteStream(dest);
    } catch (err) {
      return reject(err);
    }

    file.on('error', (err) => {
      try {
        if (fs.existsSync(dest)) {
          fs.unlinkSync(dest);
        }
      } catch { /* ignore */ }
      reject(err);
    });

    https
      .get(url, (response) => {
        if (response.statusCode === 302 || response.statusCode === 301) {
          file.close();
          try {
            if (fs.existsSync(dest)) {
              fs.unlinkSync(dest);
            }
          } catch { /* ignore */ }

          if (!response.headers.location) {
            reject(new Error('Download redirect did not provide a location.'));
            return;
          }

          downloadFile(response.headers.location, dest)
            .then(resolve)
            .catch(reject);
          return;
        }

        if (response.statusCode !== 200) {
          file.close();
          try {
            if (fs.existsSync(dest)) {
              fs.unlinkSync(dest);
            }
          } catch { /* ignore */ }
          reject(new Error(`Download failed with HTTP ${response.statusCode}.`));
          return;
        }

        response.pipe(file);

        file.on('finish', () => {
          file.close(() => resolve());
        });
      })
      .on('error', (error) => {
        file.close();
        try {
          if (fs.existsSync(dest)) {
            fs.unlinkSync(dest);
          }
        } catch { /* ignore */ }
        reject(error);
      });
  });
}

async function extractZip(zipPath: string, destDir: string): Promise<void> {
  if (process.platform === 'win32') {
    await execAsync(
      `powershell -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force"`,
    );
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

export async function installAdb(
  log: (message: string, isError?: boolean) => void = (message, isError) => {
    if (isError) {
      console.error(message);
    } else {
      console.log(message);
    }
  },
): Promise<boolean> {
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
    if (p === 'adb' || fs.existsSync(p)) {
      if (await isAdbExecutable(p)) {
        log(`Working system ADB detected at ${p}. Skipping download.`);
        return true;
      }
    }
  }

  // 1. Try container / system package manager first on Linux
  if (await tryContainerPackageInstall(log)) {
    return true;
  }

  const platform = process.platform;
  const url = getDownloadUrl();

  if (!url) {
    log(`Unsupported platform or architecture for automatic ADB download: ${platform} ${process.arch}.`, true);
    return false;
  }

  const adbPath = getLocalAdbPath();
  const binDir = path.dirname(path.dirname(adbPath));
  const platformToolsDir = path.dirname(adbPath);

  // Purge crashing 35/36 builds
  if (fs.existsSync(adbPath)) {
    try {
      const { stdout } = await execAsync(`"${adbPath}" version`, { timeout: 3000 });
      if (stdout.includes('36.0.0') || stdout.includes('35.0.2')) {
        log('Purging incompatible platform-tools 35/36 binary with fdsan daemon crash...');
        fs.rmSync(platformToolsDir, { recursive: true, force: true });
      }
    } catch {
      fs.rmSync(platformToolsDir, { recursive: true, force: true });
    }
  }

  if (fs.existsSync(adbPath) && (await isAdbExecutable(adbPath))) {
    return true;
  }

  const zipPath = path.join(binDir, 'platform-tools.zip');

  try {
    fs.mkdirSync(binDir, { recursive: true });

    log(`Downloading ADB for ${platform} (${process.arch})...`);
    await downloadFile(url, zipPath);

    log('Download complete. Extracting files...');
    await extractZip(zipPath, binDir);

    if (fs.existsSync(adbPath) && platform !== 'win32') {
      try {
        fs.chmodSync(adbPath, 0o755);
      } catch { /* ignore chmod error if non-root */ }
    }

    if (fs.existsSync(zipPath)) {
      try {
        fs.unlinkSync(zipPath);
      } catch { /* ignore */ }
    }

    if (!fs.existsSync(adbPath) || !(await isAdbExecutable(adbPath))) {
      log('ADB download completed, but the binary is not executable on this architecture/OS.', true);
      return false;
    }

    log('ADB successfully installed locally.');
    return true;
  } catch (error: unknown) {
    if (fs.existsSync(zipPath)) {
      try {
        fs.unlinkSync(zipPath);
      } catch { /* ignore */ }
    }

    log(`Failed to install ADB automatically: ${error instanceof Error ? error.message : String(error)}`, true);
    return false;
  }
}
