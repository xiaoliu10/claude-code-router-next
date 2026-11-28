import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { useConfig } from "./ConfigProvider";
import { ProviderList } from "./ProviderList";
import { providerDragId, reorderProvidersById } from "./provider-order";
import { useNavigate } from "react-router-dom";
import { geminiOauthErrorKey, isManagedGeminiOauth } from "@/utils/gemini-oauth";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { X, Trash2, Plus, Eye, EyeOff, Search, XCircle, HelpCircle, RefreshCw, Pencil } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Combobox } from "@/components/ui/combobox";
import { ComboInput } from "@/components/ui/combo-input";
import { api } from "@/lib/api";
import { getConfiguredProxyUrl, isGlobalProxyEnabled } from "@/utils/proxy";
import { parseParamValue, formatParamValue } from "@/utils/params";
import { Toast } from "@/components/ui/toast";
import type { Provider } from "@/types";
import { useProviderTelemetry } from "./use-provider-telemetry";

interface ProviderType extends Provider {}

// Enum values of default_thinking_level; anything else stored in the field is
// treated as a custom token budget and rendered as the number input below.
const DEFAULT_THINKING_ENUMS = ['none', 'low', 'medium', 'high', 'max'];
const isDefaultThinkingEnum = (value: unknown): value is string =>
  typeof value === 'string' && DEFAULT_THINKING_ENUMS.includes(value);

// Helper function to clean up references to deleted models in Router configurations and fallback lists
function cleanUpConfigModels(config: any, deletedModels: string[], providerName?: string): any {
  if (!deletedModels || deletedModels.length === 0) return config;

  // Deep copy to avoid mutating state directly
  const newConfig = JSON.parse(JSON.stringify(config));

  // Build a set containing both bare model names and "provider,model" format IDs for matching
  const deletedModelIds = new Set(deletedModels);
  if (providerName) {
    deletedModels.forEach(m => deletedModelIds.add(`${providerName},${m}`));
  }

  const cleanModelField = (field: any) => {
    if (typeof field === 'string' && deletedModelIds.has(field)) {
      return '';
    }
    return field;
  };

  const cleanModelArray = (arr: any) => {
    if (Array.isArray(arr)) {
      return arr.filter(model => !deletedModelIds.has(model));
    }
    return arr;
  };

  // 1. Clean Router configurations
  if (newConfig.Router) {
    const router = newConfig.Router;
    const scenarioFields = ['default', 'think', 'longContext', 'extendedContext', 'webSearch', 'image'];
    scenarioFields.forEach(field => {
      if (router[field] !== undefined) {
        router[field] = cleanModelField(router[field]);
      }
    });

    // 2. Clean Router family configurations
    if (router.families && typeof router.families === 'object') {
      Object.keys(router.families).forEach(familyName => {
        const family = router.families[familyName];
        if (family) {
          if (family.default !== undefined) {
            family.default = cleanModelField(family.default);
          }
          if (family.fallback && typeof family.fallback === 'object') {
            Object.keys(family.fallback).forEach(scenario => {
              const cleaned = cleanModelArray(family.fallback[scenario]);
              if (cleaned.length === 0) {
                delete family.fallback[scenario];
              } else {
                family.fallback[scenario] = cleaned;
              }
            });
            if (Object.keys(family.fallback).length === 0) {
              delete family.fallback;
            }
          }
        }
      });
    }
  }

  // 3. Clean fallback scenarios
  if (newConfig.fallback && typeof newConfig.fallback === 'object') {
    const fallback = newConfig.fallback;
    Object.keys(fallback).forEach(scenario => {
      const cleaned = cleanModelArray(fallback[scenario]);
      if (cleaned.length === 0) {
        delete fallback[scenario];
      } else {
        fallback[scenario] = cleaned;
      }
    });
    if (Object.keys(fallback).length === 0) {
      delete newConfig.fallback;
    }
  }

  return newConfig;
}

// The host knows only generic managed signals, never a plugin's site names.
// The CCR self-referential preset ("ccr", ccr_managed) is a local loopback
// endpoint carrying the user's real admin key — it is edited/deleted like any
// ordinary provider, never captured by the plugin-card management guard.
// Mirrors shared isCcrSelfProvider: the CCR self-referential preset
// ("ccr", ccr_managed) is a local loopback endpoint carrying the user's real
// admin key — it is edited/deleted like any ordinary provider, never captured
// by the plugin-card management guard.
const isCcrSelfProvider = (provider: ProviderType | null | undefined): boolean =>
  Boolean(provider && provider.name === "ccr" && provider.ccr_managed === true);

const isManagedProvider = (provider: ProviderType | null | undefined) =>
  !isCcrSelfProvider(provider) &&
  (provider?.ccr_managed === true || provider?.api_key?.startsWith("ccr-managed-") === true);

export function Providers() {
  const { t } = useTranslation();
  const { config, saveDraft, revision, refreshConfig } = useConfig();
  const [isSaving, setIsSaving] = useState(false);
  const navigate = useNavigate();
  // Plugin-owned managed entries are edited/disconnected on their own cards.
  // The managed provider's NAME is the only host-known identity; the settings
  // area forwards it as a generic focus key so the owning card can scroll to
  // and focus its section (a card that does not own the name ignores it).
  const showManagedProviderManagement = (providerName?: string) =>
    navigate('/settings?tab=providers', {
      state: { managedProviderNotice: true, managedProviderFocus: providerName ?? null },
    });
  // Contract D7: the Gemini subscription provider is managed on its Settings
  // card; the generic dialog never edits it.
  const showGeminiOauthManagement = () => {
    navigate('/settings?tab=providers', { state: { geminiOauthManagedNotice: true } });
  };
  const dialogRevision = useRef<string | null>(null);
  const [editingProviderIndex, setEditingProviderIndex] = useState<number | null>(null);
  const [deletingProviderIndex, setDeletingProviderIndex] = useState<number | null>(null);
  const [hasFetchedModels, setHasFetchedModels] = useState<Record<number, boolean>>({});
  const [providerParamInputs, setProviderParamInputs] = useState<Record<string, {name: string, value: string}>>({});
  const [modelParamInputs, setModelParamInputs] = useState<Record<string, {name: string, value: string}>>({});
  const [availableTransformers, setAvailableTransformers] = useState<{name: string; endpoint: string | null;}[]>([]);
  const [editingProviderData, setEditingProviderData] = useState<ProviderType | null>(null);
  const [isNewProvider, setIsNewProvider] = useState<boolean>(false);
  const [providerTemplates, setProviderTemplates] = useState<ProviderType[]>([]);
  const [showApiKey, setShowApiKey] = useState<Record<number, boolean>>({});
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState<string>("");
  const { healthStates, quotaUsages, probeTelemetry, refreshTelemetryRef } = useProviderTelemetry(config, isSaving);
  const [isProbingAllProviders, setIsProbingAllProviders] = useState(false);
  const [probingProviders, setProbingProviders] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'warning' } | null>(null);
  const comboInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const fetchProviderTemplates = async () => {
      try {
        const response = await fetch('https://pub-0dc3e1677e894f07bbea11b17a29e032.r2.dev/providers.json');
        if (response.ok) {
          const data = await response.json();
          setProviderTemplates(data || []);
        } else {
          console.error('Failed to fetch provider templates');
        }
      } catch (error) {
        console.error('Failed to fetch provider templates:', error);
      }
    };

    fetchProviderTemplates();
  }, []);

  // Fetch available transformers when component mounts
  useEffect(() => {
    const fetchTransformers = async () => {
      try {
        const response = await api.get<{transformers: {name: string; endpoint: string | null;}[]}>('/transformers');
        setAvailableTransformers(response.transformers);
      } catch (error) {
        console.error('Failed to fetch transformers:', error);
      }
    };

    fetchTransformers();
  }, []);

  // Handle case where config is null or undefined
  if (!config) {
    return (
      <Card className="flex h-full flex-col rounded-lg border shadow-sm">
        <CardHeader className="flex flex-row items-center justify-between border-b p-4">
          <CardTitle className="text-lg">{t("providers.title")}</CardTitle>
        </CardHeader>
        <CardContent className="flex-grow flex items-center justify-center p-4">
          <div className="text-gray-500">Loading providers configuration...</div>
        </CardContent>
      </Card>
    );
  }

  // Validate config.Providers to ensure it's an array
  const validProviders = Array.isArray(config.Providers) ? config.Providers : [];

  // Row ids must be minted against the FULL array, but the list renders a
  // possibly-filtered subset. Map by object identity (O(n)) rather than
  // indexOf (O(n^2), and wrong for a duplicated row reference).
  const fullIndexOf = (() => {
    const cache = new Map<unknown, number>();
    validProviders.forEach((p, i) => { if (!cache.has(p)) cache.set(p, i); });
    return (p: unknown): number => cache.get(p) ?? -1;
  })();


  const handleAddProvider = () => {
    const newProvider: ProviderType = { name: "", api_base_url: "", api_key: "", models: [] };
    dialogRevision.current = revision;
    setEditingProviderIndex(validProviders.length);
    setEditingProviderData(newProvider);
    setIsNewProvider(true);
    // Reset API key visibility and error when adding new provider
    setShowApiKey(prev => ({
      ...prev,
      [validProviders.length]: false
    }));
    setApiKeyError(null);
    setNameError(null);
  };

  // Shared helper: patch a single provider field and persist the full config.
  // Used by enabled toggle and proxy toggle so both go through the same
  // conditional save path.
  const persistProviderPatch = async (filteredIndex: number, patch: Partial<Provider>) => {
    if (isSaving) return;
    const actualIndex = validProviders.indexOf(filteredProviders[filteredIndex]);
    if (actualIndex === -1) return;

    const newProviders = [...validProviders];
    newProviders[actualIndex] = {
      ...newProviders[actualIndex],
      ...patch,
    };

    const newConfig = { ...config, Providers: newProviders };
    setIsSaving(true);
    try {
      const response = await saveDraft(newConfig);
      if (response.success) {
        setToast({ message: t('app.config_saved_success'), type: 'success' });
      } else {
        setToast({ message: response.message || t('app.config_saved_failed'), type: 'error' });
      }
    } catch (e) {
      console.error("Failed to persist provider patch:", e);
      setToast({ message: t('app.config_saved_failed') + ': ' + (e as Error).message, type: 'error' });
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleProvider = async (index: number, enabled: boolean) => {
    await persistProviderPatch(index, { enabled });
  };

  const handleProxyToggle = async (index: number, proxyEnabled: boolean) => {
    await persistProviderPatch(index, { proxy_enabled: proxyEnabled });
  };

  const handleEditProvider = (index: number) => {
    // Find the actual index in the original providers array
    const actualIndex = validProviders.indexOf(filteredProviders[index]);
    const provider = validProviders[actualIndex];
    if (isManagedProvider(provider)) { showManagedProviderManagement(provider.name); return; }
    if (isManagedGeminiOauth(provider)) { showGeminiOauthManagement(); return; }
    if (isSaving) return;
    dialogRevision.current = revision;
    setEditingProviderIndex(actualIndex);
    setEditingProviderData(JSON.parse(JSON.stringify(provider))); // 深拷贝
    setIsNewProvider(false);
    // Reset API key visibility and error when opening edit dialog
    setShowApiKey(prev => ({
      ...prev,
      [actualIndex]: false
    }));
    setApiKeyError(null);
    setNameError(null);
  };

  const handleSaveProvider = async () => {
    if (!editingProviderData || isSaving) return;
    if (dialogRevision.current !== revision) {
      setToast({ message: t('app.config_conflict'), type: 'error' });
      return;
    }
    // Defense in depth: never allow the generic editor to mutate a managed
    // identity, key, URL, model set or transformer, even if config refreshed.
    if (isManagedProvider(editingProviderData) ||
        (editingProviderIndex !== null && isManagedProvider(validProviders[editingProviderIndex]))) {
      showManagedProviderManagement(editingProviderData.name);
      return;
    }
    if (isManagedGeminiOauth(editingProviderData) ||
        (editingProviderIndex !== null && isManagedGeminiOauth(validProviders[editingProviderIndex]))) {
      showGeminiOauthManagement();
      return;
    }
    
    // Validate name
    if (!editingProviderData.name || editingProviderData.name.trim() === '') {
      setNameError(t("providers.name_required"));
      return;
    }
    
    // Check for duplicate names (case-insensitive)
    const trimmedName = editingProviderData.name.trim();
    const isDuplicate = validProviders.some((provider, index) => {
      // For edit mode, skip checking the current provider being edited
      if (!isNewProvider && index === editingProviderIndex) {
        return false;
      }
      return provider.name.toLowerCase() === trimmedName.toLowerCase();
    });
    
    if (isDuplicate) {
      setNameError(t("providers.name_duplicate"));
      return;
    }
    
    // Validate API key
    if (!editingProviderData.api_key || editingProviderData.api_key.trim() === '') {
      setApiKeyError(t("providers.api_key_required"));
      return;
    }
    
    // Clear errors if validation passes
    setApiKeyError(null);
    setNameError(null);
    
    if (editingProviderIndex !== null && editingProviderData) {
      const newProviders = [...validProviders];
      let deletedModels: string[] = [];
      const editingProviderName = editingProviderData.name;
      if (isNewProvider) {
        newProviders.push(editingProviderData);
      } else {
        const oldModels = validProviders[editingProviderIndex]?.models || [];
        const newModels = editingProviderData.models || [];
        deletedModels = oldModels.filter((m: string) => !newModels.includes(m));
        newProviders[editingProviderIndex] = editingProviderData;
      }
      let newConfig = { ...config, Providers: newProviders };
      if (deletedModels.length > 0) {
        newConfig = cleanUpConfigModels(newConfig, deletedModels, editingProviderName);
      }
      // Persist to server immediately
      setIsSaving(true);
      try {
        const response = await saveDraft(newConfig, dialogRevision.current);
        if (response.success) {
          setToast({ message: t('app.config_saved_success'), type: 'success' });
        } else {
          setToast({ message: response.message || t('app.config_saved_failed'), type: 'error' });
          return;
        }
      } catch (e) {
        console.error('Failed to persist provider changes:', e);
        setToast({ message: t('app.config_saved_failed') + ': ' + (e as Error).message, type: 'error' });
        return;
      } finally {
        setIsSaving(false);
      }
    }
    // Reset API key visibility for this provider
    if (editingProviderIndex !== null) {
      setShowApiKey(prev => {
        const newState = { ...prev };
        delete newState[editingProviderIndex];
        return newState;
      });
    }
    setEditingProviderIndex(null);
    setEditingProviderData(null);
    setIsNewProvider(false);
  };

  const handleCancelAddProvider = () => {
    // Reset fetched models state for this provider
    if (editingProviderIndex !== null) {
      setHasFetchedModels(prev => {
        const newState = { ...prev };
        delete newState[editingProviderIndex];
        return newState;
      });
      // Reset API key visibility for this provider
      setShowApiKey(prev => {
        const newState = { ...prev };
        delete newState[editingProviderIndex];
        return newState;
      });
    }
    setEditingProviderIndex(null);
    setEditingProviderData(null);
    setIsNewProvider(false);
    setApiKeyError(null);
    setNameError(null);
  };

  // Handle deletion by setting the correct index in the state
  const handleSetDeletingProviderIndex = (filteredIndex: number) => {
    if (isSaving) return;
    const actualIndex = validProviders.indexOf(filteredProviders[filteredIndex]);
    if (isManagedProvider(validProviders[actualIndex])) { showManagedProviderManagement(validProviders[actualIndex].name); return; }
    // Contract D7: the Gemini subscription row is removed on its own card, so
    // delete navigates there instead of opening the generic confirmation.
    if (isManagedGeminiOauth(config.Providers[actualIndex])) { showGeminiOauthManagement(); return; }
    dialogRevision.current = revision;
    setDeletingProviderIndex(filteredIndex);
  };

  // Handle deletion by passing the filtered index to get the actual index in the original array
  const handleRemoveProvider = async (filteredIndex: number) => {
    // Find the actual index in the original providers array
    const actualIndex = validProviders.indexOf(filteredProviders[filteredIndex]);
    if (dialogRevision.current !== revision) {
      setToast({ message: t('app.config_conflict'), type: 'error' });
      return;
    }
    const deletedProvider = validProviders[actualIndex];
    if (isManagedProvider(deletedProvider)) { showManagedProviderManagement(deletedProvider.name); return; }
    setDeletingProviderIndex(null);
    if (isSaving) return;
    if (isManagedGeminiOauth(deletedProvider)) {
      // Defense in depth for a config that changed under the dialog: explicit
      // disconnect of the subscription provider, never an omission save.
      setIsSaving(true);
      try {
        const response = await api.disconnectGeminiOauth();
        setToast({
          message: response?.ok === true ? t('geminiOauth.disconnected') : t(`geminiOauth.errors.${geminiOauthErrorKey(response)}`),
          type: response?.ok === true ? 'success' : 'error',
        });
      } catch (e) {
        setToast({ message: t(`geminiOauth.errors.${geminiOauthErrorKey(e)}`), type: 'error' });
      } finally {
        await refreshConfig();
        setIsSaving(false);
      }
      return;
    }
    const deletedModels = deletedProvider?.models || [];
    const deletedProviderName = deletedProvider?.name;
    const newProviders = [...validProviders];
    newProviders.splice(actualIndex, 1);
    let newConfig = { ...config, Providers: newProviders };
    if (deletedModels.length > 0) {
      newConfig = cleanUpConfigModels(newConfig, deletedModels, deletedProviderName);
    }
    setDeletingProviderIndex(null);
    // Persist to server immediately. Guard with isSaving so a concurrent
    // toggle/edit cannot overwrite this removal with a stale snapshot.
    setIsSaving(true);
    try {
      const response = await saveDraft(newConfig);
      if (response.success) {
        setToast({ message: t('app.config_saved_success'), type: 'success' });
      } else {
        setToast({ message: response.message || t('app.config_saved_failed'), type: 'error' });
      }
    } catch (e) {
      console.error('Failed to persist provider removal:', e);
      setToast({ message: t('app.config_saved_failed') + ': ' + (e as Error).message, type: 'error' });
    } finally {
      setIsSaving(false);
    }
  };

  // Drag-and-drop reorder: operate on the FULL config array (the rendered list
  // may be search-filtered) and persist immediately, same as toggles/removal.
  // Ids are minted here, against the full array, so a filtered view cannot lie
  // about a row's position (see providerDragId).
  const handleReorderProviders = async (draggedId: string, targetId: string) => {
    const all = Array.isArray(config.Providers) ? config.Providers : [];
    const reordered = reorderProvidersById(all, draggedId, targetId);
    if (reordered === all) return;
    const newConfig = { ...config, Providers: reordered };
    setIsSaving(true);
    try {
      const response = await saveDraft(newConfig);
      if (response.success) {
        setToast({ message: t('app.config_saved_success'), type: 'success' });
      } else {
        setToast({ message: response.message || t('app.config_saved_failed'), type: 'error' });
      }
    } catch (e) {
      setToast({ message: t('app.config_saved_failed') + ': ' + (e as Error).message, type: 'error' });
    } finally {
      setIsSaving(false);
    }
  };

  const handleProviderChange = (_index: number, field: string, value: any) => {
    if (editingProviderData) {
      const updatedProvider = { ...editingProviderData, [field]: value };
      setEditingProviderData(updatedProvider);
    }
  };

  const handleProviderTransformerChange = (_index: number, transformerPath: string) => {
    if (!transformerPath || !editingProviderData) return; // Don't add empty transformers
    
    const updatedProvider = { ...editingProviderData };
    
    if (!updatedProvider.transformer) {
      updatedProvider.transformer = { use: [] };
    }
    
    // Add transformer to the use array
    updatedProvider.transformer.use = [...updatedProvider.transformer.use, transformerPath];
    setEditingProviderData(updatedProvider);
  };

  const removeProviderTransformerAtIndex = (_index: number, transformerIndex: number) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    if (updatedProvider.transformer) {
      const newUseArray = [...updatedProvider.transformer.use];
      newUseArray.splice(transformerIndex, 1);
      updatedProvider.transformer.use = newUseArray;
      
      // If use array is now empty and no other properties, remove transformer entirely
      if (newUseArray.length === 0 && Object.keys(updatedProvider.transformer).length === 1) {
        delete updatedProvider.transformer;
      }
    }
    
    setEditingProviderData(updatedProvider);
  };

  const handleModelTransformerChange = (_providerIndex: number, model: string, transformerPath: string) => {
    if (!transformerPath || !editingProviderData) return; // Don't add empty transformers
    
    const updatedProvider = { ...editingProviderData };
    
    if (!updatedProvider.transformer) {
      updatedProvider.transformer = { use: [] };
    }
    
    // Initialize model transformer if it doesn't exist
    if (!updatedProvider.transformer[model]) {
      updatedProvider.transformer[model] = { use: [] };
    }
    
    // Add transformer to the use array
    updatedProvider.transformer[model].use = [...updatedProvider.transformer[model].use, transformerPath];
    setEditingProviderData(updatedProvider);
  };

  const removeModelTransformerAtIndex = (_providerIndex: number, model: string, transformerIndex: number) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    if (updatedProvider.transformer && updatedProvider.transformer[model]) {
      const newUseArray = [...updatedProvider.transformer[model].use];
      newUseArray.splice(transformerIndex, 1);
      updatedProvider.transformer[model].use = newUseArray;
      
      // If use array is now empty and no other properties, remove model transformer entirely
      if (newUseArray.length === 0 && Object.keys(updatedProvider.transformer[model]).length === 1) {
        delete updatedProvider.transformer[model];
      }
    }
    
    setEditingProviderData(updatedProvider);
  };


  const addProviderTransformerParameter = (_providerIndex: number, transformerIndex: number, paramName: string, paramValue: string) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    if (!updatedProvider.transformer) {
      updatedProvider.transformer = { use: [] };
    }
    
    // Add parameter to the specified transformer in use array
    if (updatedProvider.transformer.use && updatedProvider.transformer.use.length > transformerIndex) {
      const targetTransformer = updatedProvider.transformer.use[transformerIndex];
      
      // If it's already an array with parameters, update it
      if (Array.isArray(targetTransformer)) {
        const transformerArray = [...targetTransformer];
        // Check if the second element is an object (parameters object)
        if (transformerArray.length > 1 && typeof transformerArray[1] === 'object' && transformerArray[1] !== null) {
          // Update the existing parameters object
          const existingParams = transformerArray[1] as Record<string, unknown>;
          // Parse JSON/boolean/number literals so nested objects survive the
          // round trip to config.json (a raw string would not deep-merge).
          const paramsObj: Record<string, unknown> = { ...existingParams, [paramName]: parseParamValue(paramValue) };
          transformerArray[1] = paramsObj;
        } else if (transformerArray.length > 1) {
          // If there are other elements, add the parameters object
          const paramsObj = { [paramName]: parseParamValue(paramValue) };
          transformerArray.splice(1, transformerArray.length - 1, paramsObj);
        } else {
          // Add a new parameters object
          const paramsObj = { [paramName]: parseParamValue(paramValue) };
          transformerArray.push(paramsObj);
        }
        
        updatedProvider.transformer.use[transformerIndex] = transformerArray as string | (string | Record<string, unknown> | { max_tokens: number })[];
      } else {
        // Convert to array format with parameters
        const paramsObj = { [paramName]: parseParamValue(paramValue) };
        updatedProvider.transformer.use[transformerIndex] = [targetTransformer as string, paramsObj];
      }
    }
    
    setEditingProviderData(updatedProvider);
  };


  const removeProviderTransformerParameterAtIndex = (_providerIndex: number, transformerIndex: number, paramName: string) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    if (!updatedProvider.transformer?.use || updatedProvider.transformer.use.length <= transformerIndex) {
      return;
    }
    
    const targetTransformer = updatedProvider.transformer.use[transformerIndex];
    if (Array.isArray(targetTransformer) && targetTransformer.length > 1) {
      const transformerArray = [...targetTransformer];
      // Check if the second element is an object (parameters object)
      if (typeof transformerArray[1] === 'object' && transformerArray[1] !== null) {
        const paramsObj = { ...(transformerArray[1] as Record<string, unknown>) };
        delete paramsObj[paramName];
        
        // If the parameters object is now empty, remove it
        if (Object.keys(paramsObj).length === 0) {
          transformerArray.splice(1, 1);
        } else {
          transformerArray[1] = paramsObj;
        }
        
        updatedProvider.transformer.use[transformerIndex] = transformerArray;
        setEditingProviderData(updatedProvider);
      }
    }
  };

  const addModelTransformerParameter = (_providerIndex: number, model: string, transformerIndex: number, paramName: string, paramValue: string) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    if (!updatedProvider.transformer) {
      updatedProvider.transformer = { use: [] };
    }
    
    if (!updatedProvider.transformer[model]) {
      updatedProvider.transformer[model] = { use: [] };
    }
    
    // Add parameter to the specified transformer in use array
    if (updatedProvider.transformer[model].use && updatedProvider.transformer[model].use.length > transformerIndex) {
      const targetTransformer = updatedProvider.transformer[model].use[transformerIndex];
      
      // If it's already an array with parameters, update it
      if (Array.isArray(targetTransformer)) {
        const transformerArray = [...targetTransformer];
        // Check if the second element is an object (parameters object)
        if (transformerArray.length > 1 && typeof transformerArray[1] === 'object' && transformerArray[1] !== null) {
          // Update the existing parameters object
          const existingParams = transformerArray[1] as Record<string, unknown>;
          // Parse JSON/boolean/number literals so nested objects survive the
          // round trip to config.json (a raw string would not deep-merge).
          const paramsObj: Record<string, unknown> = { ...existingParams, [paramName]: parseParamValue(paramValue) };
          transformerArray[1] = paramsObj;
        } else if (transformerArray.length > 1) {
          // If there are other elements, add the parameters object
          const paramsObj = { [paramName]: parseParamValue(paramValue) };
          transformerArray.splice(1, transformerArray.length - 1, paramsObj);
        } else {
          // Add a new parameters object
          const paramsObj = { [paramName]: parseParamValue(paramValue) };
          transformerArray.push(paramsObj);
        }
        
        updatedProvider.transformer[model].use[transformerIndex] = transformerArray as string | (string | Record<string, unknown> | { max_tokens: number })[];
      } else {
        // Convert to array format with parameters
        const paramsObj = { [paramName]: parseParamValue(paramValue) };
        updatedProvider.transformer[model].use[transformerIndex] = [targetTransformer as string, paramsObj];
      }
    }
    
    setEditingProviderData(updatedProvider);
  };


  const removeModelTransformerParameterAtIndex = (_providerIndex: number, model: string, transformerIndex: number, paramName: string) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    if (!updatedProvider.transformer?.[model]?.use || updatedProvider.transformer[model].use.length <= transformerIndex) {
      return;
    }
    
    const targetTransformer = updatedProvider.transformer[model].use[transformerIndex];
    if (Array.isArray(targetTransformer) && targetTransformer.length > 1) {
      const transformerArray = [...targetTransformer];
      // Check if the second element is an object (parameters object)
      if (typeof transformerArray[1] === 'object' && transformerArray[1] !== null) {
        const paramsObj = { ...(transformerArray[1] as Record<string, unknown>) };
        delete paramsObj[paramName];
        
        // If the parameters object is now empty, remove it
        if (Object.keys(paramsObj).length === 0) {
          transformerArray.splice(1, 1);
        } else {
          transformerArray[1] = paramsObj;
        }
        
        updatedProvider.transformer[model].use[transformerIndex] = transformerArray;
        setEditingProviderData(updatedProvider);
      }
    }
  };

  const handleAddModel = (_index: number, model: string) => {
    if (!model.trim() || !editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    // Handle case where provider.models might be null or undefined
    const models = Array.isArray(updatedProvider.models) ? [...updatedProvider.models] : [];
    
    // Check if model already exists
    if (!models.includes(model.trim())) {
      models.push(model.trim());
      updatedProvider.models = models;
      setEditingProviderData(updatedProvider);
    }
  };

    const handleTemplateImport = (value: string) => {
    if (!value) return;
    try {
      const selectedTemplate = JSON.parse(value);
      if (selectedTemplate) {
        const currentName = editingProviderData?.name;
        const newProviderData = JSON.parse(JSON.stringify(selectedTemplate));

        if (!isNewProvider && currentName) {
          newProviderData.name = currentName;
        }
        
        setEditingProviderData(newProviderData as ProviderType);
      }
    } catch (e) {
      console.error("Failed to parse template", e);
    }
  };

  const handleRemoveModel = (_providerIndex: number, modelIndex: number) => {
    if (!editingProviderData) return;
    
    const updatedProvider = { ...editingProviderData };
    
    // Handle case where provider.models might be null or undefined
    const models = Array.isArray(updatedProvider.models) ? [...updatedProvider.models] : [];
    
    // Handle case where modelIndex might be out of bounds
    if (modelIndex >= 0 && modelIndex < models.length) {
      models.splice(modelIndex, 1);
      updatedProvider.models = models;
      setEditingProviderData(updatedProvider);
    }
  };

  const editingProvider = editingProviderData || (editingProviderIndex !== null ? validProviders[editingProviderIndex] : null);

  // Filter providers based on search term
  const filteredProviders = validProviders.filter(provider => {
    if (!searchTerm) return true;
    const term = searchTerm.toLowerCase();
    // Check provider name and URL
    if (
      (provider.name && provider.name.toLowerCase().includes(term)) ||
      (provider.api_base_url && provider.api_base_url.toLowerCase().includes(term))
    ) {
      return true;
    }
    // Check models
    if (provider.models && Array.isArray(provider.models)) {
      return provider.models.some(model => 
        model && model.toLowerCase().includes(term)
      );
    }
    return false;
  });

  const handleProbeProvider = async (providerName: string) => {
    if (!providerName || probingProviders.has(providerName)) return;
    setProbingProviders((current) => new Set(current).add(providerName));
    try {
      const result = await api.probeProvider(providerName);
      await refreshTelemetryRef.current();
      if (result.success) {
        setToast({
          message: result.isSlow
            ? t("providers.probe_slow", { provider: providerName, latency: result.latencyMs ?? "?" })
            : t("providers.probe_success_latency", { provider: providerName, latency: result.latencyMs ?? "?" }),
          type: result.isSlow ? "warning" : "success",
        });
      } else if (result.errorKind === "timeout") {
        setToast({ message: t("providers.probe_timeout", { provider: providerName }), type: "warning" });
      } else {
        setToast({ message: t("providers.probe_failed", { provider: providerName }), type: "warning" });
      }
    } catch (error) {
      setToast({ message: t("providers.probe_failed", { provider: providerName }) + ': ' + (error as Error).message, type: 'error' });
    } finally {
      setProbingProviders((current) => {
        const next = new Set(current);
        next.delete(providerName);
        return next;
      });
    }
  };

  const handleProbeAllProviders = async () => {
    if (isProbingAllProviders) return;
    setIsProbingAllProviders(true);
    try {
      const result = await api.probeAllProviders();
      await refreshTelemetryRef.current();
      const slowCount = result.results.filter((entry) => entry.success && entry.isSlow).length;
      setToast({
        message: slowCount > 0
          ? t("providers.probe_all_complete_slow", { success: result.successCount, total: result.total, slow: slowCount })
          : t("providers.probe_all_complete", { success: result.successCount, total: result.total }),
        type: result.successCount === result.total && slowCount === 0 ? "success" : "warning",
      });
    } catch (error) {
      setToast({ message: t("providers.probe_all_failed") + ': ' + (error as Error).message, type: 'error' });
    } finally {
      setIsProbingAllProviders(false);
    }
  };

  return (
    <Card className="flex h-full flex-col glass-card border-white/10 shadow-xl overflow-hidden">
      <CardHeader className="flex flex-col border-b border-white/10 bg-white/5 p-5 gap-4">
        <div className="flex flex-row items-center justify-between">
          <CardTitle className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            {t("providers.title")} 
            <span className="text-xs bg-primary/20 text-primary px-2 py-1 rounded-full font-bold ml-1">
              {filteredProviders.length}/{validProviders.length}
            </span>
          </CardTitle>
          <div className="flex items-center gap-2">
            <Button
              onClick={handleProbeAllProviders}
              variant="outline"
              size="sm"
              disabled={isProbingAllProviders}
              className="h-9 px-3 rounded-xl"
              title={t("providers.probe_all")}
            >
              <RefreshCw className={`h-4 w-4 mr-1 ${isProbingAllProviders ? "animate-spin" : ""}`} />
              {t("providers.probe_all")}
            </Button>
            <Button onClick={handleAddProvider} disabled={isSaving} size="sm" className="h-9 px-4 rounded-xl">
              <Plus className="h-4 w-4 mr-1" />
              {t("providers.add")}
            </Button>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative flex-1 group">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/60 group-focus-within:text-primary transition-colors" />
            <Input
              placeholder={t("providers.search")}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-9 bg-white/5 border-white/10 focus:bg-white/10 transition-all rounded-xl h-10"
            />
          </div>
          {searchTerm && (
            <Button 
              variant="ghost" 
              size="icon"
              onClick={() => setSearchTerm("")}
              className="h-10 w-10 rounded-xl hover:bg-white/10"
            >
              <XCircle className="h-4 w-4" />
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex-grow overflow-y-auto p-6 custom-scrollbar">
        <ProviderList
          providers={filteredProviders}
          providerIds={filteredProviders.map((p) => providerDragId(p, fullIndexOf(p)))}
          healthStates={healthStates}
          quotaUsages={quotaUsages}
          probeTelemetry={probeTelemetry}
          onEdit={handleEditProvider}
          onRemove={handleSetDeletingProviderIndex}
          onToggle={handleToggleProvider}
          onProbe={handleProbeProvider}
          probingProviders={probingProviders}
          proxyUrl={getConfiguredProxyUrl(config)}
          proxyGlobalEnabled={isGlobalProxyEnabled(config.PROXY_GLOBAL_ENABLED)}
          saving={isSaving}
          onProxyToggle={handleProxyToggle}
          onReorder={handleReorderProviders}
        />
      </CardContent>

      {/* Edit Dialog */}
      <Dialog open={editingProviderIndex !== null} onOpenChange={(open) => {
        if (!open) {
          handleCancelAddProvider();
        }
      }}>
        <DialogContent className="max-h-[80vh] flex flex-col sm:max-w-2xl" onPointerDownOutside={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>{t("providers.edit")}</DialogTitle>
          </DialogHeader>
          {editingProvider && editingProviderIndex !== null && (
            <div className="space-y-4 p-4 overflow-y-auto flex-grow">
              {providerTemplates.length > 0 && (
                <div className="space-y-2">
                  <Label>{t("providers.import_from_template")}</Label>
                  <Combobox
                    options={providerTemplates.map(p => ({ label: p.name, value: JSON.stringify(p) }))}
                    value=""
                    onChange={handleTemplateImport}
                    placeholder={t("providers.select_template")}
                    emptyPlaceholder={t("providers.no_templates_found")}
                  />
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="name">{t("providers.name")}</Label>
                <Input 
                  id="name" 
                  value={editingProvider.name || ''} 
                  onChange={(e) => {
                    handleProviderChange(editingProviderIndex, 'name', e.target.value);
                    // Clear name error when user starts typing
                    if (nameError) {
                      setNameError(null);
                    }
                  }}
                  className={nameError ? "border-red-500" : ""}
                />
                {nameError && (
                  <p className="text-sm text-red-500">{nameError}</p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="api_base_url">{t("providers.api_base_url")}</Label>
                <Input id="api_base_url" value={editingProvider.api_base_url || ''} onChange={(e) => handleProviderChange(editingProviderIndex, 'api_base_url', e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="api_key">{t("providers.api_key")}</Label>
                <div className="relative">
                  <Input
                    id="api_key"
                    type={showApiKey[editingProviderIndex || 0] ? "text" : "password"}
                    value={editingProvider.api_key || ''}
                    onChange={(e) => handleProviderChange(editingProviderIndex, 'api_key', e.target.value)}
                    className={apiKeyError ? "border-red-500" : ""}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-2 top-1/2 transform -translate-y-1/2 h-8 w-8"
                    onClick={() => {
                      const index = editingProviderIndex || 0;
                      setShowApiKey(prev => ({
                        ...prev,
                        [index]: !prev[index]
                      }));
                    }}
                  >
                    {showApiKey[editingProviderIndex || 0] ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </Button>
                </div>
                {apiKeyError && (
                  <p className="text-sm text-red-500">{apiKeyError}</p>
                )}
              </div>
              {editingProvider.api_base_url && (/dashscope\.aliyuncs\.com|xf-yun\.com|xfyun\.cn|xfyun\.com/i.test(editingProvider.api_base_url)) && (
              <div className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor="quota_token">{t("providers.quota_token")}</Label>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <HelpCircle className="h-3.5 w-3.5 text-gray-400 cursor-help" />
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-xs text-xs">
                        {t("providers.quota_token_tooltip")}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
                <Input
                  id="quota_token"
                  type="password"
                  placeholder={t("providers.quota_token_placeholder")}
                  value={editingProvider.quota_token || ''}
                  onChange={(e) => handleProviderChange(editingProviderIndex, 'quota_token', e.target.value)}
                />
              </div>
              )}
              {/* Aliyun MaaS Token Plan: Cookie (quota_token) + SEC_TOKEN (quota_sec_token).
                  Only shown for maas.aliyuncs.com hosts; dashscope/xfyun keep the block above. */}
              {editingProvider.api_base_url && (/maas\.aliyuncs\.com/i.test(editingProvider.api_base_url)) && (
              <div className="space-y-3 rounded-lg border bg-slate-50/50 p-3">
                <div className="space-y-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="quota_token_maas">{t("providers.quota_token")}</Label>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <HelpCircle className="h-3.5 w-3.5 text-gray-400 cursor-help" />
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-xs text-xs">
                          {t("providers.quota_token_tooltip_maas")}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                  <Input
                    id="quota_token_maas"
                    type="password"
                    placeholder={t("providers.quota_token_placeholder")}
                    value={editingProvider.quota_token || ''}
                    onChange={(e) => handleProviderChange(editingProviderIndex, 'quota_token', e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="quota_sec_token">{t("providers.quota_sec_token")}</Label>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <HelpCircle className="h-3.5 w-3.5 text-gray-400 cursor-help" />
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-xs text-xs">
                          {t("providers.quota_sec_token_tooltip")}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                  <Input
                    id="quota_sec_token"
                    type="password"
                    placeholder={t("providers.quota_sec_token_placeholder")}
                    value={editingProvider.quota_sec_token || ''}
                    onChange={(e) => handleProviderChange(editingProviderIndex, 'quota_sec_token', e.target.value)}
                  />
                </div>
              </div>
              )}
              {/* Quota backend for private relays (quota_framework) and the
                  display currency (quota_currency). Non-secret settings only:
                  the API key above stays the only credential this form owns,
                  and the LiteLLM personal access token (quota_litellm_token)
                  is intentionally NOT editable here — it is a secret and is
                  configured through the raw JSON editor if a relay needs it. */}
              <div className="grid grid-cols-2 gap-3 rounded-lg border bg-slate-50/50 p-3">
                <div className="space-y-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="quota_framework">{t("providers.quota_framework")}</Label>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <HelpCircle className="h-3.5 w-3.5 text-gray-400 cursor-help" />
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-xs text-xs">
                          {t("providers.quota_framework_tooltip")}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                  <Select
                    value={editingProvider.quota_framework || 'auto'}
                    onValueChange={(val) =>
                      handleProviderChange(
                        editingProviderIndex,
                        'quota_framework',
                        val === 'auto' ? undefined : val
                      )
                    }
                  >
                    <SelectTrigger id="quota_framework" className="bg-white">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{t("providers.quota_framework_auto")}</SelectItem>
                      <SelectItem value="litellm">litellm</SelectItem>
                      <SelectItem value="newapi">newapi</SelectItem>
                      <SelectItem value="oneapi">oneapi</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="quota_currency">{t("providers.quota_currency")}</Label>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <HelpCircle className="h-3.5 w-3.5 text-gray-400 cursor-help" />
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-xs text-xs">
                          {t("providers.quota_currency_tooltip")}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                  <Input
                    id="quota_currency"
                    placeholder={t("providers.quota_currency_placeholder")}
                    value={editingProvider.quota_currency || ''}
                    onChange={(e) =>
                      handleProviderChange(
                        editingProviderIndex,
                        'quota_currency',
                        e.target.value.trim() ? e.target.value.trim().toUpperCase() : undefined
                      )
                    }
                  />
                </div>
              </div>
              {/* Wakeup configuration */}
              <div className="space-y-4 rounded-lg border bg-slate-50/50 p-3">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5 pr-2">
                    <Label htmlFor="wakeup_enabled" className="text-sm font-medium">
                      {t("providers.wakeup_enabled")}
                    </Label>
                    <p className="text-[11px] text-muted-foreground leading-normal">
                      {t("providers.wakeup_desc")}
                    </p>
                  </div>
                  <Switch
                    id="wakeup_enabled"
                    checked={editingProvider.wakeup_enabled === true}
                    onCheckedChange={(checked) =>
                      handleProviderChange(editingProviderIndex, 'wakeup_enabled', checked)
                    }
                  />
                </div>

                {editingProvider.wakeup_enabled && (
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div className="space-y-2">
                      <Label htmlFor="wakeup_time">{t("providers.wakeup_time")}</Label>
                      <Input
                        id="wakeup_time"
                        type="time"
                        value={editingProvider.wakeup_time || '06:00'}
                        onChange={(e) =>
                          handleProviderChange(editingProviderIndex, 'wakeup_time', e.target.value)
                        }
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="wakeup_model">{t("providers.wakeup_model")}</Label>
                      <Select
                        value={editingProvider.wakeup_model || ''}
                        onValueChange={(val) =>
                          handleProviderChange(editingProviderIndex, 'wakeup_model', val)
                        }
                      >
                        <SelectTrigger id="wakeup_model" className="bg-white">
                          <SelectValue placeholder={t("providers.select_models")} />
                        </SelectTrigger>
                        <SelectContent className="max-h-[200px]">
                          {(editingProvider.models || []).map((model: string) => (
                            <SelectItem key={model} value={model}>
                              {model}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                )}
              </div>
              {/* Default thinking level */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5">
                  <Label htmlFor="default_thinking_level" className="text-sm font-medium">
                    {t("providers.default_thinking_level")}
                  </Label>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <HelpCircle className="h-3.5 w-3.5 text-gray-400 cursor-help" />
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-xs text-xs">
                        {t("providers.default_thinking_level_tooltip")}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
                <Select
                  value={
                    isDefaultThinkingEnum(editingProvider.default_thinking_level)
                      ? editingProvider.default_thinking_level
                      : editingProvider.default_thinking_level
                        ? 'custom'
                        : 'none'
                  }
                  onValueChange={(val) =>
                    handleProviderChange(
                      editingProviderIndex,
                      'default_thinking_level',
                      val === 'none' ? '' : val === 'custom' ? 'minimal' : val
                    )
                  }
                >
                  <SelectTrigger id="default_thinking_level">
                    <SelectValue placeholder={t("providers.default_thinking_level_none")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t("providers.default_thinking_level_none")}</SelectItem>
                    <SelectItem value="low">{t("providers.default_thinking_level_low")}</SelectItem>
                    <SelectItem value="medium">{t("providers.default_thinking_level_medium")}</SelectItem>
                    <SelectItem value="high">{t("providers.default_thinking_level_high")}</SelectItem>
                    <SelectItem value="max">{t("providers.default_thinking_level_max")}</SelectItem>
                    <SelectItem value="custom">{t("providers.default_thinking_level_custom")}</SelectItem>
                  </SelectContent>
                </Select>
                {editingProvider.default_thinking_level &&
                 !isDefaultThinkingEnum(editingProvider.default_thinking_level) && (
                  <Input
                    id="default_thinking_budget"
                    type="text"
                    placeholder={t("providers.default_thinking_level_custom_placeholder")}
                    value={String(editingProvider.default_thinking_level)}
                    onChange={(e) =>
                      handleProviderChange(editingProviderIndex, 'default_thinking_level', e.target.value)
                    }
                  />
                )}
                {editingProvider.default_thinking_level &&
                 !isDefaultThinkingEnum(editingProvider.default_thinking_level) && (
                  <p className="text-[11px] text-muted-foreground leading-normal">
                    {t("providers.default_thinking_level_custom_hint")}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="models">{t("providers.models")}</Label>
                <div className="space-y-2">
                  <div className="flex gap-2">
                    <div className="flex-1">
                      {hasFetchedModels[editingProviderIndex] ? (
                        <ComboInput
                          ref={comboInputRef}
                          options={(editingProvider.models || []).map((model: string) => ({ label: model, value: model }))}
                          value=""
                          onChange={() => {
                            // 只更新输入值，不添加模型
                          }}
                          onEnter={(value) => {
                            if (editingProviderIndex !== null) {
                              handleAddModel(editingProviderIndex, value);
                            }
                          }}
                          inputPlaceholder={t("providers.models_placeholder")}
                        />
                      ) : (
                        <Input 
                          id="models" 
                          placeholder={t("providers.models_placeholder")} 
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && e.currentTarget.value.trim() && editingProviderIndex !== null) {
                              handleAddModel(editingProviderIndex, e.currentTarget.value);
                              e.currentTarget.value = '';
                            }
                          }}
                        />
                      )}
                    </div>
                    <Button 
                      onClick={() => {
                        if (hasFetchedModels[editingProviderIndex] && comboInputRef.current) {
                          // 使用ComboInput的逻辑
                          const comboInput = comboInputRef.current as unknown as { getCurrentValue(): string; clearInput(): void };
                          const currentValue = comboInput.getCurrentValue();
                          if (currentValue && currentValue.trim() && editingProviderIndex !== null) {
                            handleAddModel(editingProviderIndex, currentValue.trim());
                            // 清空ComboInput
                            comboInput.clearInput();
                          }
                        } else {
                          // 使用普通Input的逻辑
                          const input = document.getElementById('models') as HTMLInputElement;
                          if (input && input.value.trim() && editingProviderIndex !== null) {
                            handleAddModel(editingProviderIndex, input.value);
                            input.value = '';
                          }
                        }
                      }}
                    >
                      {t("providers.add_model")}
                    </Button>
                    {/* <Button 
                      onClick={() => editingProvider && fetchAvailableModels(editingProvider)}
                      disabled={isFetchingModels}
                      variant="outline"
                    >
                      {isFetchingModels ? t("providers.fetching_models") : t("providers.fetch_available_models")}
                    </Button> */}
                  </div>
                  <div className="flex flex-wrap gap-2 pt-2">
                    {(editingProvider.models || []).map((model: string, modelIndex: number) => (
                      <Badge key={modelIndex} variant="outline" className="font-normal flex items-center gap-1">
                        {model}
                        <button 
                          type="button" 
                          className="ml-1 rounded-full hover:bg-gray-200"
                          onClick={() => editingProviderIndex !== null && handleRemoveModel(editingProviderIndex, modelIndex)}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </Badge>
                    ))}
                  </div>
                </div>
              </div>
              
              {/* Provider Transformer Selection */}
              <div className="space-y-2">
                <Label>{t("providers.provider_transformer")}</Label>
                
                {/* Add new transformer */}
                <div className="flex gap-2">
                  <Combobox
                    options={availableTransformers.map(t => ({
                      label: t.name,
                      value: t.name
                    }))}
                    value=""
                    onChange={(value) => {
                      if (editingProviderIndex !== null) {
                        handleProviderTransformerChange(editingProviderIndex, value);
                      }
                    }}
                    placeholder={t("providers.select_transformer")}
                    emptyPlaceholder={t("providers.no_transformers")}
                  />
                </div>
                
                {/* Display existing transformers */}
                {editingProvider.transformer?.use && editingProvider.transformer.use.length > 0 && (
                  <div className="space-y-2 mt-2">
                    <div className="text-sm font-medium text-gray-700">{t("providers.selected_transformers")}</div>
                    {editingProvider.transformer.use.map((transformer: string | (string | Record<string, unknown> | { max_tokens: number })[], transformerIndex: number) => (
                      <div key={transformerIndex} className="border rounded-md p-3">
                        <div className="flex gap-2 items-center mb-2">
                          <div className="flex-1 bg-gray-50 rounded p-2 text-sm">
                            {typeof transformer === 'string' ? transformer : Array.isArray(transformer) ? String(transformer[0]) : String(transformer)}
                          </div>
                          <Button 
                            variant="outline" 
                            size="icon"
                            onClick={() => {
                              if (editingProviderIndex !== null) {
                                removeProviderTransformerAtIndex(editingProviderIndex, transformerIndex);
                              }
                            }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                        
                        {/* Transformer-specific Parameters */}
                        <div className="mt-2 pl-4 border-l-2 border-gray-200">
                          <Label className="text-sm">{t("providers.transformer_parameters")}</Label>
                          <div className="space-y-2 mt-1">
                            <div className="flex gap-2">
                              <Input 
                                placeholder={t("providers.parameter_name")}
                                value={providerParamInputs[`provider-${editingProviderIndex}-transformer-${transformerIndex}`]?.name || ""}
                                onChange={(e) => {
                                  const key = `provider-${editingProviderIndex}-transformer-${transformerIndex}`;
                                  setProviderParamInputs(prev => ({
                                    ...prev,
                                    [key]: {
                                      ...prev[key] || {name: "", value: ""},
                                      name: e.target.value
                                    }
                                  }));
                                }}
                              />
                              <Input 
                                placeholder={t("providers.parameter_value")}
                                value={providerParamInputs[`provider-${editingProviderIndex}-transformer-${transformerIndex}`]?.value || ""}
                                onChange={(e) => {
                                  const key = `provider-${editingProviderIndex}-transformer-${transformerIndex}`;
                                  setProviderParamInputs(prev => ({
                                    ...prev,
                                    [key]: {
                                      ...prev[key] || {name: "", value: ""},
                                      value: e.target.value
                                    }
                                  }));
                                }}
                              />
                              <Button 
                                size="sm"
                                onClick={() => {
                                  if (editingProviderIndex !== null) {
                                    const key = `provider-${editingProviderIndex}-transformer-${transformerIndex}`;
                                    const paramInput = providerParamInputs[key];
                                    if (paramInput && paramInput.name && paramInput.value) {
                                      addProviderTransformerParameter(editingProviderIndex, transformerIndex, paramInput.name, paramInput.value);
                                      setProviderParamInputs(prev => ({
                                        ...prev,
                                        [key]: {name: "", value: ""}
                                      }));
                                    }
                                  }
                                }}
                              >
                                <Plus className="h-4 w-4" />
                              </Button>
                            </div>
                            
                            {/* Display existing parameters for this transformer */}
                            {(() => {
                              // Get parameters for this specific transformer
                              if (!editingProvider.transformer?.use || editingProvider.transformer.use.length <= transformerIndex) {
                                return null;
                              }
                              
                              const targetTransformer = editingProvider.transformer.use[transformerIndex];
                              let params = {};
                              
                              if (Array.isArray(targetTransformer) && targetTransformer.length > 1) {
                                // Check if the second element is an object (parameters object)
                                if (typeof targetTransformer[1] === 'object' && targetTransformer[1] !== null) {
                                  params = targetTransformer[1] as Record<string, unknown>;
                                }
                              }
                              
                              return Object.keys(params).length > 0 ? (
                                <div className="space-y-1">
                                  {Object.entries(params).map(([key, value]) => (
                                    <div key={key} className="flex items-center justify-between bg-gray-50 rounded p-2">
                                      <div className="text-sm break-all">
                                        <span className="font-medium">{key}:</span> {formatParamValue(value)}
                                      </div>
                                      <div className="flex shrink-0">
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          className="h-6 w-6 p-0"
                                          title={t("providers.edit_parameter")}
                                          onClick={() => {
                                            // Load the stored pair back into the
                                            // name/value inputs so it can be edited
                                            // in place; saving overwrites the key.
                                            const inputKey = `provider-${editingProviderIndex}-transformer-${transformerIndex}`;
                                            setProviderParamInputs(prev => ({
                                              ...prev,
                                              [inputKey]: { name: key, value: formatParamValue(value) }
                                            }));
                                          }}
                                        >
                                          <Pencil className="h-3 w-3" />
                                        </Button>
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          className="h-6 w-6 p-0"
                                          onClick={() => {
                                            if (editingProviderIndex !== null) {
                                              // We need a function to remove parameters from a specific transformer
                                              removeProviderTransformerParameterAtIndex(editingProviderIndex, transformerIndex, key);
                                            }
                                          }}
                                        >
                                          <X className="h-3 w-3" />
                                        </Button>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              ) : null;
                            })()}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              
              {/* Model-specific Transformers */}
              {editingProvider.models && editingProvider.models.length > 0 && (
                <div className="space-y-2">
                  <Label>{t("providers.model_transformers")}</Label>
                  <div className="space-y-3">
                    {(editingProvider.models || []).map((model: string, modelIndex: number) => (
                      <div key={modelIndex} className="border rounded-md p-3">
                        <div className="font-medium text-sm mb-2">{model}</div>
                        {/* Add new transformer */}
                        <div className="flex gap-2">
                          <div className="flex-1 flex gap-2">
                            <Combobox
                              options={availableTransformers.map(t => ({
                                label: t.name,
                                value: t.name
                              }))}
                              value=""
                              onChange={(value) => {
                                if (editingProviderIndex !== null) {
                                  handleModelTransformerChange(editingProviderIndex, model, value);
                                }
                              }}
                              placeholder={t("providers.select_transformer")}
                              emptyPlaceholder={t("providers.no_transformers")}
                            />
                          </div>
                        </div>
                        
                        {/* Display existing transformers */}
                        {editingProvider.transformer?.[model]?.use && editingProvider.transformer[model].use.length > 0 && (
                          <div className="space-y-2 mt-2">
                            <div className="text-sm font-medium text-gray-700">{t("providers.selected_transformers")}</div>
                            {editingProvider.transformer[model].use.map((transformer: string | (string | Record<string, unknown> | { max_tokens: number })[], transformerIndex: number) => (
                              <div key={transformerIndex} className="border rounded-md p-3">
                                <div className="flex gap-2 items-center mb-2">
                                  <div className="flex-1 bg-gray-50 rounded p-2 text-sm">
                                    {typeof transformer === 'string' ? transformer : Array.isArray(transformer) ? String(transformer[0]) : String(transformer)}
                                  </div>
                                  <Button 
                                    variant="outline" 
                                    size="icon"
                                    onClick={() => {
                                      if (editingProviderIndex !== null) {
                                        removeModelTransformerAtIndex(editingProviderIndex, model, transformerIndex);
                                      }
                                    }}
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </Button>
                                </div>
                                
                                {/* Transformer-specific Parameters */}
                                <div className="mt-2 pl-4 border-l-2 border-gray-200">
                                  <Label className="text-sm">{t("providers.transformer_parameters")}</Label>
                                  <div className="space-y-2 mt-1">
                                    <div className="flex gap-2">
                                      <Input 
                                        placeholder={t("providers.parameter_name")}
                                        value={modelParamInputs[`model-${editingProviderIndex}-${model}-transformer-${transformerIndex}`]?.name || ""}
                                        onChange={(e) => {
                                          const key = `model-${editingProviderIndex}-${model}-transformer-${transformerIndex}`;
                                          setModelParamInputs(prev => ({
                                            ...prev,
                                            [key]: {
                                              ...prev[key] || {name: "", value: ""},
                                              name: e.target.value
                                            }
                                          }));
                                        }}
                                      />
                                      <Input 
                                        placeholder={t("providers.parameter_value")}
                                        value={modelParamInputs[`model-${editingProviderIndex}-${model}-transformer-${transformerIndex}`]?.value || ""}
                                        onChange={(e) => {
                                          const key = `model-${editingProviderIndex}-${model}-transformer-${transformerIndex}`;
                                          setModelParamInputs(prev => ({
                                            ...prev,
                                            [key]: {
                                              ...prev[key] || {name: "", value: ""},
                                              value: e.target.value
                                            }
                                          }));
                                        }}
                                      />
                                      <Button 
                                        size="sm"
                                        onClick={() => {
                                          if (editingProviderIndex !== null) {
                                            const key = `model-${editingProviderIndex}-${model}-transformer-${transformerIndex}`;
                                            const paramInput = modelParamInputs[key];
                                            if (paramInput && paramInput.name && paramInput.value) {
                                              addModelTransformerParameter(editingProviderIndex, model, transformerIndex, paramInput.name, paramInput.value);
                                              setModelParamInputs(prev => ({
                                                ...prev,
                                                [key]: {name: "", value: ""}
                                              }));
                                            }
                                          }
                                        }}
                                      >
                                        <Plus className="h-4 w-4" />
                                      </Button>
                                    </div>
                                    
                                    {/* Display existing parameters for this transformer */}
                                    {(() => {
                                      // Get parameters for this specific transformer
                                      if (!editingProvider.transformer?.[model]?.use || editingProvider.transformer[model].use.length <= transformerIndex) {
                                        return null;
                                      }
                                      
                                      const targetTransformer = editingProvider.transformer[model].use[transformerIndex];
                                      let params = {};
                                      
                                      if (Array.isArray(targetTransformer) && targetTransformer.length > 1) {
                                        // Check if the second element is an object (parameters object)
                                        if (typeof targetTransformer[1] === 'object' && targetTransformer[1] !== null) {
                                          params = targetTransformer[1] as Record<string, unknown>;
                                        }
                                      }
                                      
                                      return Object.keys(params).length > 0 ? (
                                        <div className="space-y-1">
                                          {Object.entries(params).map(([key, value]) => (
                                            <div key={key} className="flex items-center justify-between bg-gray-50 rounded p-2">
                                              <div className="text-sm break-all">
                                                <span className="font-medium">{key}:</span> {formatParamValue(value)}
                                              </div>
                                              <div className="flex shrink-0">
                                                <Button
                                                  variant="ghost"
                                                  size="sm"
                                                  className="h-6 w-6 p-0"
                                                  title={t("providers.edit_parameter")}
                                                  onClick={() => {
                                                    // Load the stored pair back into the
                                                    // name/value inputs so it can be edited
                                                    // in place; saving overwrites the key.
                                                    const inputKey = `model-${editingProviderIndex}-${model}-transformer-${transformerIndex}`;
                                                    setModelParamInputs(prev => ({
                                                      ...prev,
                                                      [inputKey]: { name: key, value: formatParamValue(value) }
                                                    }));
                                                  }}
                                                >
                                                  <Pencil className="h-3 w-3" />
                                                </Button>
                                                <Button
                                                  variant="ghost"
                                                  size="sm"
                                                  className="h-6 w-6 p-0"
                                                  onClick={() => {
                                                    if (editingProviderIndex !== null) {
                                                      // We need a function to remove parameters from a specific transformer
                                                      removeModelTransformerParameterAtIndex(editingProviderIndex, model, transformerIndex, key);
                                                    }
                                                  }}
                                                >
                                                  <X className="h-3 w-3" />
                                                </Button>
                                              </div>
                                            </div>
                                          ))}
                                        </div>
                                      ) : null;
                                    })()}
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              
            </div>
          )}
          <div className="space-y-3 mt-auto">
            <div className="flex justify-end gap-2">
              {/* <Button 
                variant="outline" 
                onClick={() => editingProvider && testConnectivity(editingProvider)}
                disabled={isTestingConnectivity || !editingProvider}
              >
                <Wifi className="mr-2 h-4 w-4" />
                {isTestingConnectivity ? t("providers.testing") : t("providers.test_connectivity")}
              </Button> */}
              <Button onClick={handleSaveProvider} disabled={isSaving}>{isSaving ? "..." : t("app.save")}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={deletingProviderIndex !== null} onOpenChange={() => { setDeletingProviderIndex(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("providers.delete")}</DialogTitle>
            <DialogDescription>
              {t("providers.delete_provider_confirm")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setDeletingProviderIndex(null); }}>{t("providers.cancel")}</Button>
            <Button variant="destructive" onClick={() => deletingProviderIndex !== null && handleRemoveProvider(deletingProviderIndex)}>
              {t("providers.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          onClose={() => setToast(null)}
        />
      )}
    </Card>
  );
}
