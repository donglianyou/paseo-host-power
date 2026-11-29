import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { HostEnvironment } from "../shared/contracts";

const execFileAsync = promisify(execFile);
const cloudHardware =
  /\b(?:amazon ec2|google compute engine|alibaba cloud|tencent cloud|oracle ?cloud|digitalocean|hetzner|vultr|linode|huawei cloud|scaleway|ovhcloud)\b/i;
const cloudIds = new Set([
  "akamai",
  "aliyun",
  "aws",
  "azure",
  "digitalocean",
  "ec2",
  "gce",
  "google",
  "hetzner",
  "huaweicloud",
  "ibmcloud",
  "linode",
  "nifcloud",
  "oci",
  "oracle",
  "scaleway",
  "tencentcloud",
  "vultr",
]);

const dmiFields = ["sys_vendor", "product_name", "product_version", "bios_vendor", "board_vendor"];

export function hasCloudHostIdentity(hardware: string, cloudId = ""): boolean {
  return cloudHardware.test(hardware) || cloudIds.has(cloudId.trim().toLowerCase());
}

async function readIdentityFile(file: string): Promise<string> {
  return readFile(file, "utf8").catch(() => "");
}

export async function detectHostEnvironment(): Promise<HostEnvironment> {
  const options = { timeout: 1500, maxBuffer: 32 * 1024, windowsHide: true };

  if (process.platform === "linux") {
    if (
      existsSync("/.dockerenv") ||
      existsSync("/run/.containerenv") ||
      process.env.KUBERNETES_SERVICE_HOST
    ) {
      return "container";
    }

    const [hardware, cloudId, container, cgroups] = await Promise.all([
      Promise.all(dmiFields.map((field) => readIdentityFile(`/sys/class/dmi/id/${field}`))),
      readIdentityFile("/run/cloud-init/cloud-id"),
      readIdentityFile("/run/systemd/container"),
      readIdentityFile("/proc/1/cgroup"),
    ]);
    if (container.trim() || /\b(?:docker|kubepods|libpod|lxc)\b/i.test(cgroups)) {
      return "container";
    }
    // Check the namespace before the DMI: containers can see their cloud host's board.
    const inContainer = await execFileAsync("systemd-detect-virt", ["--container"], options).then(
      () => true,
      () => false,
    );
    if (inContainer) return "container";
    return hasCloudHostIdentity(hardware.join("\n"), cloudId) ? "cloud" : "physical";
  }

  if (process.platform === "win32") {
    const systemBin = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const [hardware, azureAgent] = await Promise.all([
      execFileAsync(
        path.win32.join(systemBin, "reg.exe"),
        ["query", "HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS"],
        options,
      ).then(
        ({ stdout }) => stdout,
        () => "",
      ),
      // Azure's generic "Virtual Machine" SMBIOS name is shared with local Hyper-V guests.
      execFileAsync(
        path.win32.join(systemBin, "sc.exe"),
        ["query", "WindowsAzureGuestAgent"],
        options,
      ).then(
        () => true,
        () => false,
      ),
    ]);
    return azureAgent || hasCloudHostIdentity(hardware) ? "cloud" : "physical";
  }

  return "physical";
}
