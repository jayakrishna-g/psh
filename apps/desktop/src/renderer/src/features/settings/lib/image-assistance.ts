type ImageModel = {
  id?: string | null;
  llm_id?: string | null;
  display_name?: string | null;
  model_name?: string | null;
  enabled?: boolean;
  supports_image_input?: boolean | null;
};
type ImageProvider = {
  id: string;
  display_name?: string;
  enabled: boolean;
  incognito?: boolean;
  models: ImageModel[];
};

export function imageAssistanceChoices(providers: ImageProvider[], currentId: string) {
  return providers.filter((provider) => provider.enabled && !provider.incognito).flatMap((provider) =>
    provider.models.flatMap((model) => {
      const id = model.llm_id || model.id;
      if (!id || id === currentId || model.enabled === false || model.supports_image_input !== true) return [];
      return [{ id, label: `${provider.display_name || provider.id} · ${model.display_name || model.model_name || id}` }];
    }),
  );
}
