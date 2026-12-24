import { admin, obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { claudeCode } from "./plugin.ts";

export const ClaudeCode = claudeCode.thing("provider", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: admin, for: "people" },
	input: obj({}),
	ticks: {},
});

export const NAME = "Claude Code (local)";
