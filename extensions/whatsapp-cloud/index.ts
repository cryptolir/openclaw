import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { whatsappCloudDock, whatsappCloudPlugin } from "./src/channel.js";
import { setWhatsAppCloudRuntime } from "./src/runtime.js";
import { WEBHOOK_PATH } from "./src/settings.js";
import { handleWhatsAppCloudWebhook } from "./src/webhook.js";

const plugin = {
  id: "whatsapp-cloud",
  name: "WhatsApp Cloud",
  description: "Official WhatsApp numbers through the AgentGlob WhatsApp router",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    setWhatsAppCloudRuntime(api.runtime);
    api.registerChannel({ plugin: whatsappCloudPlugin, dock: whatsappCloudDock });
    api.registerHttpRoute({ path: WEBHOOK_PATH, handler: handleWhatsAppCloudWebhook });
  },
};

export default plugin;
