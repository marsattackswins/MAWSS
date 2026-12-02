/** Product identity — use these everywhere instead of hardcoding the name. */
export const MAWS = "MAWS" as const;

export const MAWS_FULL_NAME = "Market Analysis & Workflow System" as const;

export const MAWS_TAGLINE = "Market Analysis & Workflow System" as const;

/** localStorage / persist namespace for workspace state */
export const MAWS_WORKSPACE_KEY = "maws.workspace.v6" as const;

/** Last Vela palette applied by the shell (black | dark | classic | gruvbox | light).
 *  Shared with the journal so a direct /journal visit uses the chart's theme. */
export const MAWS_APP_THEME_KEY = "maws.app-theme" as const;
