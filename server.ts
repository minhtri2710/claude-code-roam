import { defineFacet, EpochMs, forbidden, invalid, type JsonValue, method, obj, reportError, unknown } from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE, ModelId, ModelProviderInfo, ModelsRefreshedAt, PromptCache, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { callerKey, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { CheckSchedule, ModelDefinitions, ModelRows, modelDefinition, modelInfo, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { ClaudeCode, NAME } from "./contract.ts";
import { claudeCode } from "./plugin.ts";
import { discoverClaudeModels, getClaudeStatus, LOGIN_HINT, POWERSHELL_ENV } from "./src/claude-cli.ts";
import { CLAUDE_CODE_MODELS, type ClaudeCodeModel, type DiscoveredClaudeModel, modelFromDiscovery, PROVIDER_ID } from "./src/model-catalog.ts";

const PROVIDER_ENV_NAMES = ["PI_CLAUDE_CODE_COMMAND", "PI_CLAUDE_CODE_CONFIG_DIR", "CLAUDE_CONFIG_DIR", POWERSHELL_ENV];
const REFRESH_MS = 4 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;

type Offered = { readonly model: ClaudeCodeModel; readonly discovery?: DiscoveredClaudeModel };
type Catalog = { readonly offered: ReadonlyMap<string, Offered>; readonly refreshedAt: ModelsRefreshedAt };

// Kept across activations of the object below, so a request doesn't wait for a new discovery each time.
let latest: Catalog = {
	offered: new Map(CLAUDE_CODE_MODELS.map((model) => [model.id, { model }])),
	refreshedAt: { kind: "never" },
};

const Models = claudeCode.local("models", {
	version: 1,
	params: {},
	members: {
		rows: ModelRows,
		info: ModelProviderInfo,
		refreshedAt: ModelsRefreshedAt,
		definition: method(obj({ model: ModelId }), unknown()),
		refresh: method(obj({})),
	},
});

const PromptCacheValue = claudeCode.thingValue(ClaudeCode, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

function providerEnvironment(): Record<string, string> {
	return Object.fromEntries(PROVIDER_ENV_NAMES.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
}

export default defineFacet((host, self) => {
	host.serve(Models, (_params, object) => {
		const catalog = object.writable<Catalog>(latest);
		const login = object.writable<Pick<ModelProviderInfo, "method" | "status">>({ method: "oauth", status: "signedIn" });
		const schedule = new CheckSchedule();
		let ended: AbortSignal | undefined;
		let running: Promise<void> | undefined;
		const discover = async () => {
			try {
				const status = await getClaudeStatus(process.env, ended);
				if (!status.diagnostic) {
					login.set({ method: status.subscription ? "oauth" : "api_key", status: status.loggedIn ? "signedIn" : "signInAgain" });
				}
				if (!status.loggedIn) throw new Error(status.detail ?? LOGIN_HINT);
				const offered = new Map<string, Offered>();
				for (const discovery of await discoverClaudeModels(process.env, ended)) {
					const model = modelFromDiscovery(discovery);
					offered.set(model.id, { model, discovery });
				}
				latest = { offered, refreshedAt: { kind: "refreshed", at: Date.now() as EpochMs } };
				catalog.set(latest);
				schedule.dueIn(REFRESH_MS);
			} catch (error) {
				schedule.dueIn(RETRY_MS);
				throw error;
			}
		};
		const refresh = () => (running ??= discover().finally(() => { running = undefined; }));
		object.open(async (ctx) => { ended = ctx.abortSignal; }, () => {});
		schedule.dueAt(latest.refreshedAt.kind === "refreshed" ? latest.refreshedAt.at + REFRESH_MS : 0);
		object.onLive((ctx) => schedule.run(async (ctx) => {
			await refresh().catch((error: unknown) => {
				if (!ctx.abortSignal?.aborted) reportError("claude-code: models were not refreshed", error, ctx);
			});
		}, ctx));
		return {
			rows: modelRows(object, object.derive([catalog], ([{ offered }]) => [...offered.values()].map(({ model }) => modelInfo(model)))),
			info: object.derive([login], ([now]): ModelProviderInfo => ({
				providerType: PROVIDER_ID as ProviderTypeId,
				providerName: NAME,
				...now,
				catalog: { kind: "listed" },
			})),
			refreshedAt: object.derive([catalog], ([{ refreshedAt }]) => refreshedAt),
			definition: async ({ model: id }) => {
				// After a restart a chosen model may be one only discovery knows.
				if (!catalog.value.offered.has(id) && catalog.value.refreshedAt.kind === "never") await refresh().catch(() => {});
				const found = catalog.value.offered.get(id);
				return found ? modelDefinition({ ...found.model, discovery: found.discovery } as ClaudeCodeModel) : null;
			},
			refresh: async () => {
				try {
					await refresh();
				} catch (error) {
					throw invalid("args", error instanceof Error ? error.message : String(error));
				}
				return null;
			},
		};
	});
	thingServer(host, ClaudeCode, {
		values: [PromptCacheValue],
		making: async ({ by }, ctx) => {
			if (by.kind !== "person" || !(await ctx.get(OwnerAccess, { callerKey: callerKey({ ...by, name: "" }) })).owner.value) {
				throw forbidden("Only a Pi owner may expose the server's Claude Code login.");
			}
			const status = await getClaudeStatus(process.env, ctx.abortSignal);
			if (!status.loggedIn) throw invalid("args", status.detail ?? LOGIN_HINT);
		},
		implement: ({ thing, self: object }) => {
			const models = object.get(Models, {});
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				info: object.derive([models.info], ([info]) => info),
				models: object.list("models", models.rows).value,
				authorize: async () => ({ auth: { apiKey: "external-process" }, env: providerEnvironment(), source: "Claude Code CLI" }),
				signInAgain: async () => { throw invalid("args", LOGIN_HINT); },
				modelsRefreshedAt: object.derive([models.refreshedAt], ([at]) => at),
				refreshModels: (_args, ctx) => models.refresh({}, ctx),
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
	});
	self.contribute(ModelDefinitions, [{
		kind: ClaudeCode.name,
		definition: async (_provider, model, ctx) =>
			((await (await ctx.get(Models, {})).definition({ model }, ctx)) ?? undefined) as JsonValue | undefined,
	}]);
});
