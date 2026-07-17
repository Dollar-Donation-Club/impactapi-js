// Main factory function and widget type
export { createWidget, createPreviewWidget } from "./widget-client"
export type { Widget } from "./widget-client"

// Metrics widget factory function and type
export { createMetricsWidget } from "./metrics-widget-client"
export type { MetricsWidget } from "./metrics-widget-client"

// Configuration types
export type {
	WidgetConfig,
	PreviewWidgetConfig,
	WidgetStyleMode,
} from "@ddc/shared"

// Metrics widget configuration types
export type {
	MetricsWidgetConfig,
	MetricsWidgetStyleMode,
	MetricsWidgetSize,
} from "@ddc/shared"

// Event types
export type {
	WidgetEventMap,
	ReadyEventData,
	ErrorEventData,
	AllocationsUpdatedEventData,
	ResizeEventData,
	DestroyedEventData,
} from "@ddc/shared"

// Metrics widget event types
export type {
	MetricsWidgetEventMap,
	MetricsReadyEventData,
	MetricsFilterChangedEventData,
} from "@ddc/shared"

// Data types
export type {
	SessionData,
	SessionType,
	Allocation,
	Campaign,
	ImpactCalculation,
} from "@ddc/shared"

// Metrics data types
export type {
	MetricsData,
	MetricsSummary,
	MetricsSummaryItem,
	MetricsHistoryItem,
	MetricsPagination,
} from "@ddc/shared"

// Error handling
export { WidgetError, WidgetErrorCode, WidgetErrors } from "@ddc/shared"
