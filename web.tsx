import { defineFacet, type InputOf, Translations } from "@earendil-works/pi-roam/v1";
import { ErrorLine, type MakeProps, NeurologyIcon, RowList, type ThingSettingsProps, thingPage, useAction, useMakeState, useMessages } from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { ClaudeCode, NAME } from "./contract.ts";
import { claudeCode } from "./plugin.ts";

const messages = claudeCode.messages({ en: {
	title: NAME,
	make: "Uses the Claude Code login on the Pi server. Sign in there with claude auth login first. Anyone who can use this provider in this place can spend that account's quota.",
	signedIn: "Claude Code is installed and logged in",
	signedOut: "Claude Code is not ready. Run claude auth login on the Pi server, then refresh the models.",
} });

const STATUS_READ = ["info"] as const;
const SETTINGS_READ = ["info", "models", "modelsRefreshedAt", "promptCache"] as const;

function Make({ onState }: MakeProps<InputOf<typeof ClaudeCode>>) {
	const { t } = useMessages(messages);
	useMakeState(onState, () => ({ kind: "ready", input: {} }), []);
	return <p>{t("make")}</p>;
}

function Status({ held }: ThingSettingsProps<typeof ClaudeCode, typeof STATUS_READ>) {
	const { t } = useMessages(messages);
	return <span>{t(held.data.info.status === "signedIn" ? "signedIn" : "signedOut")}</span>;
}

function Settings({ thing, held, readOnly }: ThingSettingsProps<typeof ClaudeCode, typeof SETTINGS_READ>) {
	const { info, models, modelsRefreshedAt, promptCache } = held.data;
	const manage = readOnly ? undefined : held.can.manage;
	const refreshing = useAction(held.can.manage);
	return (
		<>
			<RowList>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					refresh={manage && { run: () => void refreshing.run((ctx) => manage.refreshModels({}, ctx)), pending: refreshing.pending }}
				/>
			</RowList>
			<ErrorLine text={refreshing.error} />
			<PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />
		</>
	);
}

export default defineFacet((_host, self) => {
	thingPage(self, ClaudeCode, {
		title: messages.message("title"), icon: NeurologyIcon, views: [], configuration: true,
		make: { component: Make },
		settings: { component: Settings, read: SETTINGS_READ },
		status: { component: Status, read: STATUS_READ },
	});
	self.contribute(Translations, messages.translations);
});
