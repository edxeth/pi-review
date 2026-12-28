import { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Pi's model runtime with a fixed list of models, and without its files, credentials and network. */
export function modelRuntime(models) {
	return Object.assign(Object.create(ModelRuntime.prototype), {
		getAvailable: async () => models,
		getAvailableSnapshot: () => models,
		getModel: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
		getError: () => undefined,
		refresh: async () => ({ aborted: false, errors: new Map() }),
	});
}
