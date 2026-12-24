import { defineFacet, type Provider } from "@earendil-works/pi-roam/v1";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { ClaudeCode, NAME } from "./contract.ts";
import { CLAUDE_CODE_MODELS, type DiscoveredClaudeModel, modelFromDiscovery, PROVIDER_ID } from "./src/model-catalog.ts";
import { streamClaudeCode } from "./src/stream.ts";

const stream: typeof streamClaudeCode = (model, context, options) => {
	// The server discovers models; this process needs the same routes and capabilities.
	const { discovery } = model as typeof model & { discovery?: DiscoveredClaudeModel };
	if (discovery) modelFromDiscovery(discovery);
	return streamClaudeCode(model, context, options);
};

export const localProvider: Provider = {
	id: PROVIDER_ID,
	name: NAME,
	auth: { apiKey: { name: NAME, resolve: async () => ({ auth: { apiKey: "external-process" } }) } },
	getModels: () => CLAUDE_CODE_MODELS,
	stream: (model, context, options) => stream(model, context, { ...options, toolChoice: undefined }),
	streamSimple: stream,
};

export default defineFacet((_host, self) => {
	thingHarness(self, ClaudeCode);
	self.contribute(ModelProviderCode, [{ kind: ClaudeCode.name, load: async () => localProvider }]);
});
