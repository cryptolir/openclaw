import type { PluginRuntime } from "openclaw/plugin-sdk";

let runtime: PluginRuntime | null = null;

export function setWhatsAppCloudRuntime(next: PluginRuntime): void {
  runtime = next;
}

export function getWhatsAppCloudRuntime(): PluginRuntime {
  if (!runtime) {
    throw new Error("WhatsApp Cloud runtime not initialized");
  }
  return runtime;
}
