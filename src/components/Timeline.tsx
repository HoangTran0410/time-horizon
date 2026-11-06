import React, {
  Suspense,
  useDeferredValue,
  useEffect,
  lazy,
  useMemo,
  useRef,
  useState,
} from "react";
import { FileText, FolderOpen, Plus } from "lucide-react";
import { MotionConfig } from "motion/react";
import { ThemeMode } from "../constants/theme";
import {
  Event,
  EventCollectionMeta,
  StoredEvent,
  TimelineLayoutMode,
} from "../constants/types";
import {
  BIG_BANG_YEAR,
  CAMERA_FIT_PADDING,
  GOOGLE_CLIENT_ID,
  MAX_ZOOM,
  MIN_ZOOM,
} from "../constants";
import { CollectionEditor } from "./CollectionEditor";
import { EventEditor } from "./EventEditor";
import { Sidebar } from "./Sidebar";
import { Controller } from "./Controller";
import { BackupModeDialog } from "./BackupModeDialog";
import { ConfirmDialog, type ConfirmDialogOptions } from "./ConfirmDialog";
import { ShareModal } from "./ShareModal";
import { ImportEventsDialog } from "./ImportEventsDialog";
import { EventInfoPanel } from "./EventInfoPanel";
import { Toolbar } from "./Toolbar";
import { ControlCenterPanel } from "./ControlCenterPanel";
import { SpatialSettingsPanel } from "./SpatialSettingsPanel";
import { SyncPanel } from "./SyncPanel";
import { TimelineGuidanceOverlay } from "./TimelineGuidanceOverlay";
import { TimelineCanvasViewport } from "./TimelineCanvasViewport";
import { WarpOverlay } from "./TimelineMarkers";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { TimelineFirstRunHint } from "./TimelineFirstRunHint";
import {
  getKeyboardCameraRange,
  getTimelineKeyAction,
  isEditableKeyTarget,
} from "./timelineKeyboard";
import {
  createSpatialAnchorFromViewport,
  createLocalDateStamp,
  createNewTimelineEvent,
  getEventTimelineRange,
  getEventTimelineYear,
  stripRuntimeEventIds,
} from "../helpers";
import { getLocalizedEventTitle } from "../helpers/localization";
import { exportCollectionToCsv, parseCsvEvents } from "../helpers/csv";
import { useI18n } from "../i18n";
import { useAutoTimelineOrientation } from "../hooks/useAutoTimelineOrientation";
import { useStableCallback } from "../hooks/useStableCallback";
import { useTimelineCollections } from "../hooks/useTimelineCollections";
import { useTimelineShareUrl } from "../hooks/useTimelineShareUrl";
import { useTimelineViewport } from "../hooks/useTimelineViewport";
import {
  buildSyncProjectionSnapshot,
  hasPendingSyncableChanges as hasPendingSyncableChangesForSync,
} from "../sync";
import {
  type DriveBackupMode,
  loadSyncProjectionFromGoogleDrive,
  loadGoogleDriveWorkspaceSummary,
  requestGoogleDriveAccessToken,
  revokeGoogleDriveAccessToken,
  syncProjectionToGoogleDrive,
} from "../sync/googleDrive";
import {
  filterTimelineSearchEvents,
  findEventByIdInCollections,
  sanitizeImportedEvents,
  useStore,
  type ImportedCollectionInput,
} from "../stores";

const LazyTimelineSpatialBackground = lazy(async () => {
  const module = await import("./TimelineSpatialBackground");
  return { default: module.TimelineSpatialBackground };
});

interface TimelineProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  onBackToLanding: () => void;
}

/** The full-screen overlay panels, of which at most one is open at a time. */
type OverlayPanel = "settings" | "spatial" | "sync" | "share" | null;

const TIMELINE_LANE_FALLBACK_COLORS = [
  "#38bdf8",
  "#a78bfa",
  "#34d399",
  "#fb923c",
  "#f472b6",
  "#facc15",
] as const;

type CollectionTransferPayload = {
  version: number;
  source: "time-horizon";
  exportedAt: string;
  collections: Array<{
    meta: EventCollectionMeta;
    events: StoredEvent[];
    color?: string | null;
    visible?: boolean;
  }>;
};

export const Timeline = ({
  theme,
  onToggleTheme,
  onBackToLanding,
}: TimelineProps) => {
  const { language, t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const [confirmDialog, setConfirmDialog] =
    useState<ConfirmDialogOptions | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [pendingImportEvents, setPendingImportEvents] = useState<
    Event[] | null
  >(null);
  const [pendingImportDialog, setPendingImportDialog] = useState(false);
  const [editingCollection, setEditingCollection] =
    useState<EventCollectionMeta | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [timelineLayoutMode, setTimelineLayoutMode] =
    useState<TimelineLayoutMode>("compact");
  /**
   * Only one full-screen overlay panel may be open at a time. A single value
   * (rather than one boolean each) makes that mutual exclusion structural —
   * previously all four could be true at once, stacking their dim layers.
   */
  const [overlayPanel, setOverlayPanel] = useState<OverlayPanel>(null);
  const [isShortcutsDialogOpen, setIsShortcutsDialogOpen] = useState(false);
  // Bumped by the "/" shortcut; Controller opens (and focuses) search on change.
  const [searchOpenRequest, setSearchOpenRequest] = useState(0);
  const isSettingsPanelOpen = overlayPanel === "settings";
  const isSpatialSettingsPanelOpen = overlayPanel === "spatial";
  const isSyncPanelOpen = overlayPanel === "sync";
  const shareModalOpen = overlayPanel === "share";
  const [isSyncBusy, setIsSyncBusy] = useState(false);
  const [syncProgressStep, setSyncProgressStep] = useState<string | null>(null);
  const [backupModeDialog, setBackupModeDialog] = useState<{
    remoteSnapshot: NonNullable<
      Awaited<ReturnType<typeof loadSyncProjectionFromGoogleDrive>>["remoteState"]
    >;
    collectionNames: string[];
  } | null>(null);
  const syncAccessToken = useStore((s) => s.syncAccessToken);
  const setSyncAccessToken = useStore((s) => s.setSyncAccessToken);

  // Store state — individual selectors avoid useShallow overhead
  const selectedEventId = useStore((s) => s.selectedEventId);
  const isRulerActive = useStore((s) => s.isRulerActive);
  const dimmedEventUids = useStore((s) => s.dimmedEventUids);
  const toggleEventDimmed = useStore((s) => s.toggleEventDimmed);
  const clearDimmedEvents = useStore((s) => s.clearDimmedEvents);
  const isEventInfoCollapsed = useStore((s) => s.isEventInfoCollapsed);
  const editingEventId = useStore((s) => s.editingEventId);
  const addingEvent = useStore((s) => s.addingEvent);
  const addingCollectionId = useStore((s) => s.addingCollectionId);
  const isCreatingCollection = useStore((s) => s.isCreatingCollection);
  const savedFocusYear = useStore((s) => s.savedFocusYear);
  const savedLogZoom = useStore((s) => s.savedLogZoom);
  const timelineOrientation = useStore((s) => s.timelineOrientation);
  const timelineOrientationAuto = useStore((s) => s.timelineOrientationAuto);
  const autoTimelineOrientation = useAutoTimelineOrientation();
  const verticalWheelBehavior = useStore((s) => s.verticalWheelBehavior);
  const verticalTimeDirection = useStore((s) => s.verticalTimeDirection);
  const spatialMapping = useStore((s) => s.spatialMapping);
  const isSpatialAnchorPickMode = useStore((s) => s.isSpatialAnchorPickMode);
  const syncPreferences = useStore((s) => s.syncPreferences);
  const collectionLibrary = useStore((s) => s.collectionLibrary);
  const collectionColorPreferences = useStore(
    (s) => s.collectionColorPreferences,
  );
  const deletedCollectionSyncTombstones = useStore(
    (s) => s.deletedCollectionSyncTombstones,
  );
  const focusEvent = useStore((s) => s.focusEvent);
  const previewEvent = useStore((s) => s.previewEvent);
  const clearFocusedEvent = useStore((s) => s.clearFocusedEvent);
  const reopenMobileInfoPanel = useStore((s) => s.reopenMobileInfoPanel);
  const setSavedViewport = useStore((s) => s.setSavedViewport);
  const setTimelineOrientation = useStore((s) => s.setTimelineOrientation);
  const setTimelineOrientationAuto = useStore(
    (s) => s.setTimelineOrientationAuto,
  );
  const setVerticalWheelBehavior = useStore((s) => s.setVerticalWheelBehavior);
  const setVerticalTimeDirection = useStore((s) => s.setVerticalTimeDirection);
  const setSpatialMapping = useStore((s) => s.setSpatialMapping);
  const startSpatialAnchorPickMode = useStore(
    (s) => s.startSpatialAnchorPickMode,
  );
  const stopSpatialAnchorPickMode = useStore(
    (s) => s.stopSpatialAnchorPickMode,
  );
  const setIsRulerActive = useStore((s) => s.setIsRulerActive);
  const toggleEventInfoCollapsed = useStore((s) => s.toggleEventInfoCollapsed);
  const openEventEditor = useStore((s) => s.openEventEditor);
  const closeEventEditor = useStore((s) => s.closeEventEditor);
  const openEventCreator = useStore((s) => s.openEventCreator);
  const closeEventCreator = useStore((s) => s.closeEventCreator);
  const openCollectionCreator = useStore((s) => s.openCollectionCreator);
  const closeCollectionCreator = useStore((s) => s.closeCollectionCreator);
  const downloadingCollectionIds = useStore((s) => s.downloadingCollectionIds);
  const searchQuery = useStore((s) => s.searchQuery);
  const activeMediaFilters = useStore((s) => s.activeMediaFilters);
  const timeRangeStartInput = useStore((s) => s.timeRangeStartInput);
  const timeRangeEndInput = useStore((s) => s.timeRangeEndInput);
  const showOnlyResultsOnTimeline = useStore(
    (s) => s.showOnlyResultsOnTimeline,
  );

  const {
    collections,
    collectionEventsById,
    visibleCollectionIds,
    collectionColors,
    localCollectionIds,
    catalogCollectionIds,
    writableCollections,
    timelineEvents,
    eventAccentColors,
    eventCollectionIds,
    singleVisibleCollectionId,
    findEventCollectionId,
    catalogMeta,
    editableCollectionIds,
  } = useTimelineCollections();

  const visibleCollections = useMemo(
    () =>
      collections.filter((collection) =>
        visibleCollectionIds.includes(collection.id),
      ),
    [collections, visibleCollectionIds],
  );
  const timelineLanes = useMemo(
    () =>
      visibleCollections.map((collection, index) => ({
        id: collection.id,
        label: `${collection.emoji} ${collection.name}`.trim(),
        color:
          collectionColors[collection.id] ??
          collection.color ??
          TIMELINE_LANE_FALLBACK_COLORS[
            index % TIMELINE_LANE_FALLBACK_COLORS.length
          ],
      })),
    [collectionColors, visibleCollections],
  );

  // Store actions — call directly, no need to route through hook
  const addVisibleCollection = useStore((s) => s.addVisibleCollection);
  const requestCollectionFocus = useStore((s) => s.requestCollectionFocus);
  const pendingCollectionFocusId = useStore(
    (s) => s.pendingCollectionFocusId,
  );
  const setSyncConnectionStatus = useStore((s) => s.setSyncConnectionStatus);
  const completeSyncOnboarding = useStore((s) => s.completeSyncOnboarding);
  const markSyncSuccess = useStore((s) => s.markSyncSuccess);
  const restoreSyncSnapshot = useStore((s) => s.restoreSyncSnapshot);
  const downloadCollection = useStore((s) => s.downloadCollection);
  const syncCollection = useStore((s) => s.syncCollection);
  const setCollectionVisibility = useStore((s) => s.setCollectionVisibility);
  const collectionVisibilityNonce = useStore(
    (s) => s.collectionVisibilityNonce,
  );
  const importCollections = useStore((s) => s.importCollections);
  const deleteCollection = useStore((s) => s.deleteCollection);
  const saveEvent = useStore((s) => s.saveEvent);
  const addEvent = useStore((s) => s.addEvent);
  const addEvents = useStore((s) => s.addEvents);
  const replaceCollectionEvents = useStore((s) => s.replaceCollectionEvents);
  const deleteEvent = useStore((s) => s.deleteEvent);
  const createCollection = useStore((s) => s.createCollection);
  const updateCollection = useStore((s) => s.updateCollection);
  const setCollectionColor = useStore((s) => s.setCollectionColor);
  const openSidebar = useStore((s) => s.openSidebar);
  const openSidebarExplore = useStore((s) => s.openSidebarExplore);
  const isSidebarOpen = useStore((s) => s.isSidebarOpen);
  const closeSidebar = useStore((s) => s.closeSidebar);

  /**
   * True when editing this collection would promote it from a tracked catalog
   * copy to a local fork. The promotion is silent in the store, so the editors
   * surface it before the user commits an edit.
   */
  const willForkCollection = (collectionId: string | null | undefined) =>
    Boolean(
      collectionId && collectionLibrary[collectionId]?.origin === "catalog",
    );

  /** Open an overlay panel, closing the sidebar so the two never stack. */
  const openOverlayPanel = (panel: NonNullable<OverlayPanel>) => {
    closeSidebar();
    setOverlayPanel(panel);
  };
  const closeOverlayPanel = () => setOverlayPanel(null);

  // The sidebar and the overlay panels are separate surfaces; opening the
  // sidebar dismisses whichever panel was up rather than hiding behind it.
  useEffect(() => {
    if (isSidebarOpen) {
      setOverlayPanel(null);
    }
  }, [isSidebarOpen]);

  // Escape closes the active overlay panel. Individual panels previously had
  // no key handling at all, so there was no way out but the close button.
  useEffect(() => {
    if (!overlayPanel) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOverlayPanel(null);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [overlayPanel]);

  const {
    sharedCollectionIds: sharedCollectionIdsFromUrlRaw,
    sharedEventId: sharedEventIdFromUrl,
    sharedFocusYear,
    sharedLogZoom,
    sharedOrientation,
    sharedSpatialMapping,
    generateShareUrl,
  } = useTimelineShareUrl();
  const selectedEventInfo = useMemo(
    () =>
      selectedEventId
        ? findEventByIdInCollections(collectionEventsById, selectedEventId)
        : null,
    [collectionEventsById, selectedEventId],
  );
  const editingEvent = useMemo(
    () =>
      editingEventId
        ? findEventByIdInCollections(collectionEventsById, editingEventId)
        : null,
    [collectionEventsById, editingEventId],
  );
  const draftEventForCreate = useMemo(
    () => (addingEvent ? createNewTimelineEvent() : null),
    [addingEvent],
  );

  const deferredTimelineSearchQuery = useDeferredValue(searchQuery);
  const hasSharedTimelineState =
    sharedCollectionIdsFromUrlRaw.length > 0 ||
    sharedEventIdFromUrl !== null ||
    sharedFocusYear !== null ||
    sharedLogZoom !== null ||
    sharedOrientation !== null ||
    sharedSpatialMapping !== null;
  const effectiveTimelineOrientation = timelineOrientationAuto
    ? autoTimelineOrientation
    : timelineOrientation;
  const hasGoogleClientId = GOOGLE_CLIENT_ID.trim().length > 0;
  const googleClientId = GOOGLE_CLIENT_ID.trim();
  const hasPendingSyncableChanges = useMemo(
    () =>
      hasPendingSyncableChangesForSync({
        collectionLibrary,
        collectionColorPreferences,
        deletedCollectionSyncTombstones,
        syncPreferences,
      }),
    [
      collectionColorPreferences,
      collectionLibrary,
      deletedCollectionSyncTombstones,
      syncPreferences,
    ],
  );

  const resolveSyncAccessToken = async (prompt: string) => {
    if (!hasGoogleClientId) {
      throw new Error(t("syncNotConfiguredHelp"));
    }

    setSyncConnectionStatus("connecting", null);
    const accessToken = await requestGoogleDriveAccessToken({
      clientId: googleClientId,
      prompt,
    });
    setSyncAccessToken(accessToken);
    completeSyncOnboarding();
    const workspaceSummary = await loadGoogleDriveWorkspaceSummary({
      accessToken,
    });
    setSyncConnectionStatus(
      "connected",
      workspaceSummary.recoveredManifest
        ? t("syncManifestRecovered", {
            collections: workspaceSummary.manifestCollectionCount,
          })
        : workspaceSummary.hasManifest
          ? t("syncRemoteSummary", {
              collections: workspaceSummary.manifestCollectionCount,
              deleted: workspaceSummary.deletedCollectionCount,
            })
          : t("syncRemoteEmpty"),
    );
    return accessToken;
  };

  const handleConnectSync = async () => {
    setIsSyncBusy(true);
    try {
      await resolveSyncAccessToken("consent");
    } catch (error) {
      setSyncConnectionStatus(
        "error",
        error instanceof Error ? error.message : t("syncError"),
      );
    } finally {
      setIsSyncBusy(false);
      setSyncProgressStep(null);
    }
  };

  const handleDisconnectSync = async () => {
    setIsSyncBusy(true);
    try {
      if (syncAccessToken) {
        await revokeGoogleDriveAccessToken(syncAccessToken);
      }
      setSyncAccessToken(null);
      setSyncConnectionStatus("disconnected", null);
      // Reset onboarding so the Connect button shows instead of sync/restore buttons
      useStore.setState((s) => ({
        syncPreferences: {
          ...s.syncPreferences,
          onboardingCompleted: false,
          lastSuccessfulSyncAt: null,
        },
      }));
    } catch (error) {
      setSyncConnectionStatus(
        "error",
        error instanceof Error ? error.message : t("syncError"),
      );
    } finally {
      setIsSyncBusy(false);
      setSyncProgressStep(null);
    }
  };

  const runBackupToDrive = async (options?: {
    backupMode?: DriveBackupMode;
    remoteSnapshotOverride?: NonNullable<
      Awaited<ReturnType<typeof loadSyncProjectionFromGoogleDrive>>["remoteState"]
    >;
  }) => {
    setIsSyncBusy(true);
    setSyncProgressStep(t("syncStepLoading"));

    try {
      const accessToken = syncAccessToken ?? (await resolveSyncAccessToken("consent"));
      const snapshot = buildSyncProjectionSnapshot({
        collectionLibrary,
        deletedCollectionSyncTombstones,
        syncPreferences,
        collectionColorPreferences,
      });
      const remoteSnapshot =
        options?.remoteSnapshotOverride ??
        (
          await loadSyncProjectionFromGoogleDrive({
            accessToken,
          })
        ).remoteState;

      if (!options?.backupMode && remoteSnapshot) {
        const localCollectionIds = new Set(
          snapshot.collections.map((collection) => collection.id),
        );
        const remoteOnlyCollections = remoteSnapshot.collections.filter(
          (collection) => !localCollectionIds.has(collection.id),
        );

        if (remoteOnlyCollections.length > 0) {
          setBackupModeDialog({
            remoteSnapshot,
            collectionNames: remoteOnlyCollections.map(
              (collection) => collection.meta?.name ?? collection.id,
            ),
          });
          setIsSyncBusy(false);
          setSyncProgressStep(null);
          return;
        }
      }

      setSyncProgressStep(t("syncStepUploading"));
      const result = await syncProjectionToGoogleDrive({
        accessToken,
        snapshot,
        backupMode: options?.backupMode ?? "merge",
      });

      markSyncSuccess({
        syncedAt: result.syncedAt,
        syncedCollections: result.syncedCollections,
        clearedDeletedCollectionIds: result.clearedDeletedCollectionIds,
      });
      setSyncConnectionStatus(
        "connected",
        t("syncRunCompleted", {
          time: new Date(result.syncedAt).toLocaleTimeString(
            language === "vi" ? "vi-VN" : "en-US",
          ),
        }),
      );
    } catch (error) {
      const isAuthError =
        error instanceof Error &&
        (error.message.includes("authentication") ||
          error.message.includes("credential") ||
          error.message.includes("401") ||
          error.message.includes("invalid authentication"));
      setSyncConnectionStatus(
        "error",
        isAuthError
          ? t("syncAuthExpired")
          : error instanceof Error
            ? error.message
            : t("syncError"),
      );
    } finally {
      setIsSyncBusy(false);
      setSyncProgressStep(null);
    }
  };

  const handleBackupToDrive = async () => {
    await runBackupToDrive();
  };

  const applyRemoteRestoreSnapshot = (
    remoteSnapshot: NonNullable<
      Awaited<
        ReturnType<typeof loadSyncProjectionFromGoogleDrive>
      >["remoteState"]
    >,
  ) => {
    restoreSyncSnapshot(remoteSnapshot);
    setSyncConnectionStatus(
      "connected",
      t("syncRestoreCompleted", {
        collections: remoteSnapshot.collections.length,
        deleted: remoteSnapshot.deletedCollections.length,
      }),
    );
  };

  const handleRestoreFromDrive = async () => {
    setIsSyncBusy(true);
    setSyncProgressStep(t("syncStepRestoring"));

    try {
      const accessToken =
        syncAccessToken ?? (await resolveSyncAccessToken("consent"));
      const remoteStateResult = await loadSyncProjectionFromGoogleDrive({
        accessToken,
      });
      const remoteSnapshot = remoteStateResult.remoteState;

      if (!remoteSnapshot) {
        setSyncConnectionStatus("connected", t("syncRemoteEmpty"));
        setSyncProgressStep(null);
        return;
      }
      if (hasPendingSyncableChanges) {
        setConfirmDialog({
          title: t("restoreBackupTitle"),
          description: t("restoreBackupDescription"),
          confirmLabel: t("restoreBackupConfirm"),
          tone: "danger",
          onConfirm: () => {
            applyRemoteRestoreSnapshot(remoteSnapshot);
          },
        });
      } else {
        applyRemoteRestoreSnapshot(remoteSnapshot);
      }
    } catch (error) {
      const isAuthError =
        error instanceof Error &&
        (error.message.includes("authentication") ||
          error.message.includes("credential") ||
          error.message.includes("401") ||
          error.message.includes("invalid authentication"));
      setSyncConnectionStatus(
        "error",
        isAuthError
          ? t("syncAuthExpired")
          : error instanceof Error
            ? error.message
            : t("syncError"),
      );
    } finally {
      setIsSyncBusy(false);
      setSyncProgressStep(null);
    }
  };

  useEffect(() => {
    if (sharedOrientation && sharedOrientation !== timelineOrientation) {
      setTimelineOrientation(sharedOrientation);
    }
  }, [setTimelineOrientation, sharedOrientation, timelineOrientation]);

  const renderedTimelineEvents = useMemo(
    () =>
      showOnlyResultsOnTimeline
        ? filterTimelineSearchEvents(
            timelineEvents,
            deferredTimelineSearchQuery,
            activeMediaFilters,
            {
              language,
              startTimeInput: timeRangeStartInput,
              endTimeInput: timeRangeEndInput,
            },
          )
        : timelineEvents,
    [
      activeMediaFilters,
      deferredTimelineSearchQuery,
      language,
      showOnlyResultsOnTimeline,
      timeRangeEndInput,
      timeRangeStartInput,
      timelineEvents,
    ],
  );

  /**
   * Mutes are stored against the durable eventUid, but everything downstream
   * of here keys off the runtime id, so translate once per change.
   */
  const dimmedEventIds = useMemo(() => {
    if (dimmedEventUids.length === 0) return new Set<string>();
    const muted = new Set(dimmedEventUids);
    const ids = new Set<string>();
    for (const event of renderedTimelineEvents) {
      if (event.eventUid && muted.has(event.eventUid)) ids.add(event.id);
    }
    return ids;
  }, [dimmedEventUids, renderedTimelineEvents]);

  const selectedEventUid = selectedEventInfo?.eventUid ?? null;
  const isSelectedEventDimmed =
    selectedEventUid !== null && dimmedEventUids.includes(selectedEventUid);
  const handleToggleSelectedEventDimmed = () => {
    if (selectedEventUid) toggleEventDimmed(selectedEventUid);
  };

  const orderedTimelineEvents = useMemo(
    () =>
      [...renderedTimelineEvents].sort((first, second) => {
        const yearDiff =
          getEventTimelineYear(first) - getEventTimelineYear(second);
        if (yearDiff !== 0) return yearDiff;
        return first.id.localeCompare(second.id);
      }),
    [renderedTimelineEvents],
  );

  const selectedEventNeighbors = useMemo(() => {
    if (!selectedEventInfo) {
      return { previousEvent: null, nextEvent: null };
    }

    const selectedIndex = orderedTimelineEvents.findIndex(
      (event) => event.id === selectedEventInfo.id,
    );

    if (selectedIndex === -1) {
      return { previousEvent: null, nextEvent: null };
    }

    return {
      previousEvent:
        selectedIndex > 0 ? orderedTimelineEvents[selectedIndex - 1] : null,
      nextEvent:
        selectedIndex < orderedTimelineEvents.length - 1
          ? orderedTimelineEvents[selectedIndex + 1]
          : null,
    };
  }, [orderedTimelineEvents, selectedEventInfo]);

  const {
    focusPixel,
    focusYear,
    zoom,
    ticks,
    collapsedGroups,
    expandedCollapsedGroup,
    visibleBounds,
    eventLayouts,
    logicFps,
    renderFps,
    zoomRangeLabel,
    zoomTrackRef,
    zoomThumbY,
    isViewportBeforeBigBang,
    isWarping,
    warpMode,
    warpDirection,
    warpPivot,
    isWarpPivotExact,
    recordRenderFrame,
    handleWheel,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    consumeClickSuppression,
    handleFocusBigBang,
    handleFocusEvent,
    handleFocusCollapsedGroup,
    handleAutoFit,
    handleAutoFitRange,
    handleQuickZoom,
    handleJumpToDate,
    handleZoomDragStart,
    handleZoomDragMove,
    handleZoomDragEnd,
    clearFocusedEvent: clearFocusedEventFromViewport,
    currentLogZoom,
    hasBootstrappedRef,
  } = useTimelineViewport({
    containerRef,
    renderedTimelineEvents,
    selectedEventId,
    dimmedEventIds,
    initialFocusYear: hasSharedTimelineState
      ? (sharedFocusYear ?? undefined)
      : (savedFocusYear ?? undefined),
    initialLogZoom: hasSharedTimelineState
      ? (sharedLogZoom ?? undefined)
      : (savedLogZoom ?? undefined),
    orientation: effectiveTimelineOrientation,
    layoutMode: timelineLayoutMode,
    timelineLanes,
    eventLaneIds: eventCollectionIds,
    verticalWheelBehavior,
    verticalTimeDirection,
    onSelectEvent: (event) => {
      if (event) {
        // If re-selecting the same event, trigger mobile panel to re-open
        if (event.id === selectedEventId) {
          reopenMobileInfoPanel();
        }
        focusEvent(event.id);
        return;
      }

      clearFocusedEvent();
    },
    onViewportChange: ({ focusYear, logZoom }) => {
      setSavedViewport(focusYear, logZoom);
    },
    setIsRulerActive,
  });

  // Tracks the window in which a share URL is still being reassembled; see
  // the auto-fit effect below and the ?c= applier further down.
  const [isApplyingSharedUrl, setIsApplyingSharedUrl] = useState(false);

  // Auto-fit when the user turns a layer on or off.
  //
  // Keyed on the store's toggle counter rather than on `visibleCollectionIds`
  // itself: that array also fills in while a session is being reassembled —
  // from ?c= and from localStorage — and both of those arrive alongside a
  // viewport the camera has already been placed at. Auto-fitting on those
  // threw the restored frame away, so a share link carrying collections *and*
  // ?y=/?z= opened at the full 13.8-billion-year fit instead of the moment it
  // encodes, and a reload never came back to where you left off.
  const handleAutoFitRef = useRef<any | null>(null);
  useEffect(() => {
    handleAutoFitRef.current = handleAutoFit;
  }, [handleAutoFit]);

  // The one programmatic caller of setCollectionVisibility hides collections a
  // share URL did not ask for; that is still restore, not a toggle.
  const isApplyingSharedUrlRef = useRef(isApplyingSharedUrl);
  useEffect(() => {
    isApplyingSharedUrlRef.current = isApplyingSharedUrl;
  }, [isApplyingSharedUrl]);

  const lastAutoFitNonceRef = useRef(collectionVisibilityNonce);
  useEffect(() => {
    if (!hasBootstrappedRef.current) return;
    // Mount runs the effect once with the value it started at; only a real
    // change past that point is a toggle.
    if (collectionVisibilityNonce === lastAutoFitNonceRef.current) return;
    lastAutoFitNonceRef.current = collectionVisibilityNonce;
    if (isApplyingSharedUrlRef.current) return;
    // Opening a specific collection frames that collection (effect below),
    // not every visible layer.
    if (useStore.getState().pendingCollectionFocusId) return;

    // Defer to next frame so events have finished rendering first
    const frame = requestAnimationFrame(() =>
      handleAutoFitRef.current?.(false),
    );
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [collectionVisibilityNonce]);

  // Frame the collection the user just opened. Waits until its events are
  // loaded and it is visible; the request is consumed once fitted, so it also
  // lands when the collection was ready before this view mounted.
  const handleAutoFitRangeRef = useRef(handleAutoFitRange);
  useEffect(() => {
    handleAutoFitRangeRef.current = handleAutoFitRange;
  }, [handleAutoFitRange]);
  useEffect(() => {
    if (!pendingCollectionFocusId) return;
    if (!hasBootstrappedRef.current) return;
    if (!visibleCollectionIds.includes(pendingCollectionFocusId)) return;
    const events = collectionEventsById[pendingCollectionFocusId];
    if (!events) return;

    let startYear = Infinity;
    let endYear = -Infinity;
    for (const event of events) {
      const range = getEventTimelineRange(event);
      if (range.endYear < BIG_BANG_YEAR) continue;
      startYear = Math.min(startYear, range.startYear);
      endYear = Math.max(endYear, range.endYear);
    }

    const frame = requestAnimationFrame(() => {
      useStore.getState().clearCollectionFocusRequest();
      if (Number.isFinite(startYear) && Number.isFinite(endYear)) {
        handleAutoFitRangeRef.current({ startYear, endYear });
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [pendingCollectionFocusId, visibleCollectionIds, collectionEventsById]);

  const downloadedCollectionIds = useMemo(
    () => Object.keys(collectionEventsById),
    [collectionEventsById],
  );
  const hiddenDownloadedCollectionIds = useMemo(
    () =>
      downloadedCollectionIds.filter(
        (collectionId) => !visibleCollectionIds.includes(collectionId),
      ),
    [downloadedCollectionIds, visibleCollectionIds],
  );
  const shouldShowEmptyTimelineGuidance =
    !isViewportBeforeBigBang && timelineEvents.length === 0;

  const handleExportCollection = async (
    collectionId: string,
    format: "csv" | "json" = "csv",
  ): Promise<string> => {
    const collectionMeta = collections.find((c) => c.id === collectionId);
    if (!collectionMeta) {
      throw new Error("That collection could not be found for export.");
    }
    if (
      !Object.prototype.hasOwnProperty.call(collectionEventsById, collectionId)
    ) {
      throw new Error("Only downloaded collections can be exported.");
    }

    const events = collectionEventsById[collectionId] ?? [];
    const serializedEvents = stripRuntimeEventIds(events);
    const timestamp = createLocalDateStamp();
    const filename = `${collectionMeta.id}-${timestamp}`;

    let blob: Blob;
    let extension: string;

    if (format === "csv") {
      blob = exportCollectionToCsv(collectionMeta, serializedEvents);
      extension = "csv";
    } else {
      const payload: CollectionTransferPayload = {
        version: 1,
        source: "time-horizon",
        exportedAt: new Date().toISOString(),
        collections: [
          {
            meta: collectionMeta,
            events: serializedEvents,
            color: collectionColors[collectionId] ?? null,
            visible: visibleCollectionIds.includes(collectionId),
          },
        ],
      };
      blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      extension = "json";
    }

    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = `${filename}.${extension}`;
    link.click();
    URL.revokeObjectURL(blobUrl);

    return t("exportedCollection", {
      name: collectionMeta.name,
      format: extension.toUpperCase(),
    });
  };

  const handleImportCollectionFile = async (file: File) => {
    const rawText = await file.text();

    // ── CSV ──────────────────────────────────────────────────────────────────
    if (
      file.name.endsWith(".csv") ||
      rawText.trimStart().startsWith("#meta;") ||
      rawText.trimStart().startsWith("id,") ||
      rawText.trimStart().startsWith("title,")
    ) {
      try {
        const { events: parsedEvents, meta } = parseCsvEvents(rawText);
        if (parsedEvents.length === 0) {
          throw new Error(
            "No events found in that CSV. Make sure it includes a header row with: title, description, time, ...",
          );
        }

        // Self-contained CSV with #meta header — import directly, no dialog
        if (meta?.name && meta?.emoji) {
          const inputs: ImportedCollectionInput[] = [
            { meta, events: parsedEvents },
          ];
          importCollections(inputs);
          openSidebar();
          return t("importedCollection", { name: meta.name });
        }

        // Plain CSV (no embedded metadata) — prompt via ImportEventsDialog
        const events = sanitizeImportedEvents(parsedEvents);
        if (events.length === 0) {
          throw new Error(
            "The file loaded, but none of its rows matched the expected event format.",
          );
        }
        setPendingImportEvents(events);
        setPendingImportDialog(true);
        return;
      } catch (err) {
        if (err instanceof Error && !file.name.endsWith(".csv")) {
          // Not actually CSV — fall through to JSON parsing
        } else {
          throw err;
        }
      }
    }

    // ── JSON ─────────────────────────────────────────────────────────────────
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(
        "That file is not valid JSON or CSV. Make sure it has a .json or .csv extension.",
      );
    }

    // Detect flat array of events (no "meta" field on items)
    if (Array.isArray(parsed) && parsed.length > 0) {
      const first = parsed[0] as Record<string, unknown>;
      const isFlatEventArray =
        first &&
        typeof first === "object" &&
        "time" in first &&
        "title" in first &&
        !("meta" in first);

      if (isFlatEventArray) {
        const events = sanitizeImportedEvents(parsed);
        if (events.length === 0) {
          throw new Error(
            "The file loaded, but none of its events matched the expected format.",
          );
        }
        setPendingImportEvents(events);
        setPendingImportDialog(true);
        return;
      }
    }

    const rawCollections = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? "collections" in parsed &&
          Array.isArray((parsed as CollectionTransferPayload).collections)
          ? (parsed as CollectionTransferPayload).collections
          : "meta" in parsed && "events" in parsed
            ? [parsed]
            : []
        : [];

    if (rawCollections.length === 0) {
      throw new Error(
        "No collections were found in that file. Export from Time Horizon and try again.",
      );
    }

    const { importedCollectionIds } = importCollections(rawCollections);
    if (importedCollectionIds.length === 0) {
      throw new Error(
        "The file loaded, but none of its collections matched the expected format.",
      );
    }

    openSidebar();
    return t("importedCollections", { count: importedCollectionIds.length });
  };

  // ── Full-page drag-and-drop ───────────────────────────────────────────────
  const handleFileDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes("Files")) setIsDraggingFile(true);
  };

  const handleFileDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes("Files"))
      e.dataTransfer.dropEffect = "copy";
  };

  const handleFileDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.currentTarget === e.target) setIsDraggingFile(false);
  };

  const handleFileDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files[0];
    if (!file) return;
    try {
      await handleImportCollectionFile(file);
    } catch (error) {
      console.error(error);
      setImportError(
        error instanceof Error ? error.message : "Import failed unexpectedly.",
      );
    }
  };

  const handleStartAddEvent = (targetCollectionId?: string) => {
    const resolvedTargetCollectionId =
      targetCollectionId ??
      (visibleCollectionIds.length === 1 &&
      Object.prototype.hasOwnProperty.call(
        collectionEventsById,
        visibleCollectionIds[0],
      )
        ? visibleCollectionIds[0]
        : null);

    openEventCreator(resolvedTargetCollectionId);
  };

  const handleEditCollection = (collection: EventCollectionMeta) => {
    setEditingCollection(collection);
  };

  const handleCreateEvent = (
    newEvent: Event,
    targetCollectionId?: string | null,
    keepOpen?: boolean,
  ) => {
    const resolvedTargetCollectionId =
      targetCollectionId ?? addingCollectionId ?? singleVisibleCollectionId;
    if (!resolvedTargetCollectionId) return;

    addEvent(newEvent, resolvedTargetCollectionId);
    /* "Create another" — the editor has already reset itself for the next one. */
    if (keepOpen) return;
    closeEventCreator();
  };

  const handleDeleteTimelineEvent = (event: Event) => {
    const ownerCollectionId = findEventCollectionId(event.id);
    if (!ownerCollectionId) return;

    const ownerCollection = collections.find(
      (collection) => collection.id === ownerCollectionId,
    );
    const eventTitle = getLocalizedEventTitle(event, language);
    const confirmationMessage = ownerCollection
      ? t("deleteEventDescriptionWithCollection", {
          event: eventTitle,
          collection: ownerCollection.name,
        })
      : t("deleteEventDescription", {
          event: eventTitle,
        });

    setConfirmDialog({
      title: t("deleteEventTitle"),
      description: confirmationMessage,
      confirmLabel: t("deleteEventConfirm"),
      tone: "danger",
      onConfirm: () => {
        deleteEvent(event.id);
      },
    });
  };

  const handleCloseConfirmDialog = () => {
    setConfirmDialog(null);
  };

  const handleConfirmDialog = () => {
    if (!confirmDialog) return;

    const { onConfirm } = confirmDialog;
    setConfirmDialog(null);
    onConfirm();
  };

  const handleUpdateEvent = (updatedEvent: Event) => {
    saveEvent(updatedEvent);
    closeEventEditor();
  };

  const handleCreateNewCollection = (
    collection: Pick<EventCollectionMeta, "emoji" | "name" | "description">,
  ) => {
    if (pendingImportEvents) {
      handleImportEventsToNewCollection(collection);
    } else {
      const nextCollection = createCollection(collection);
      openEventCreator(nextCollection.id);
      closeCollectionCreator();
    }
  };

  const handleUpdateExistingCollection = (
    collection: Pick<EventCollectionMeta, "emoji" | "name" | "description">,
  ) => {
    if (!editingCollection) return;

    updateCollection(editingCollection.id, collection);
    setEditingCollection(null);
  };

  const handleCloseAddEvent = () => {
    closeEventCreator();
  };

  const handleImportEventsToCollection = (targetCollectionId: string) => {
    if (!pendingImportEvents) return;
    addEvents(pendingImportEvents, targetCollectionId);
    requestCollectionFocus(targetCollectionId);
    addVisibleCollection(targetCollectionId);
    setPendingImportEvents(null);
    setPendingImportDialog(false);
    openSidebar();
  };

  const handleImportEventsToNewCollection = (
    collection: Pick<EventCollectionMeta, "emoji" | "name" | "description">,
  ) => {
    if (!pendingImportEvents) return;
    const nextCollection = createCollection(collection);
    addEvents(pendingImportEvents, nextCollection.id);
    requestCollectionFocus(nextCollection.id);
    addVisibleCollection(nextCollection.id);
    closeCollectionCreator();
    setPendingImportEvents(null);
    setPendingImportDialog(false);
    openSidebar();
  };

  const handleCloseImportDialog = () => {
    closeCollectionCreator();
    setPendingImportEvents(null);
    setPendingImportDialog(false);
  };

  const sharedCollectionIdsFromUrl = useMemo(
    () =>
      sharedCollectionIdsFromUrlRaw.filter((id) =>
        catalogCollectionIds.has(id),
      ),
    [sharedCollectionIdsFromUrlRaw, catalogCollectionIds],
  );

  // Collections that are visible AND URL-shareable (i.e. can be restored from ?c= URL param).
  // Local collections are NOT shareable — they live in localStorage and are restored
  // on every load regardless of the URL. Only catalog collections go in ?c=.
  const shareableVisibleCollectionIds = useMemo(
    () =>
      visibleCollectionIds.filter(
        (id) =>
          (collectionEventsById[id]?.length ?? 0) > 0 &&
          catalogCollectionIds.has(id) &&
          !localCollectionIds.includes(id),
      ),
    [
      visibleCollectionIds,
      collectionEventsById,
      localCollectionIds,
      catalogCollectionIds,
    ],
  );
  const shareableSelectedEventId = useMemo(() => {
    if (!selectedEventInfo) return null;
    const selectedCollectionId = findEventCollectionId(selectedEventInfo.id);
    if (!selectedCollectionId) return null;
    if (!catalogCollectionIds.has(selectedCollectionId)) return null;
    if (!shareableVisibleCollectionIds.includes(selectedCollectionId))
      return null;
    return selectedEventInfo.id;
  }, [
    findEventCollectionId,
    selectedEventInfo,
    shareableVisibleCollectionIds,
    catalogCollectionIds,
  ]);

  const sharedUrlSignature = useMemo(
    () =>
      `${sharedCollectionIdsFromUrl.join(",")}::${sharedEventIdFromUrl ?? ""}`,
    [sharedCollectionIdsFromUrl, sharedEventIdFromUrl],
  );
  const lastAppliedSharedUrlSignatureRef = useRef<string | null>(null);
  const sharedUrlFocusFrameRef = useRef<number | null>(null);
  const sharedUrlFocusRequestedSignatureRef = useRef<string | null>(null);
  const [
    sharedUrlCollectionsReadySignature,
    setSharedUrlCollectionsReadySignature,
  ] = useState<string | null>(null);

  useEffect(() => {
    if (lastAppliedSharedUrlSignatureRef.current === sharedUrlSignature) {
      return;
    }

    if (
      sharedCollectionIdsFromUrl.length === 0 &&
      sharedEventIdFromUrl === null
    ) {
      if (sharedUrlFocusFrameRef.current !== null) {
        window.cancelAnimationFrame(sharedUrlFocusFrameRef.current);
        sharedUrlFocusFrameRef.current = null;
      }
      sharedUrlFocusRequestedSignatureRef.current = null;
      setSharedUrlCollectionsReadySignature(null);
      lastAppliedSharedUrlSignatureRef.current = sharedUrlSignature;
      setIsApplyingSharedUrl(false);
      return;
    }

    let isCancelled = false;
    const requestedCollectionIds = new Set(sharedCollectionIdsFromUrl);
    setIsApplyingSharedUrl(true);
    setSharedUrlCollectionsReadySignature(null);
    sharedUrlFocusRequestedSignatureRef.current = null;

    if (sharedUrlFocusFrameRef.current !== null) {
      window.cancelAnimationFrame(sharedUrlFocusFrameRef.current);
      sharedUrlFocusFrameRef.current = null;
    }

    for (const collectionId of visibleCollectionIds.filter((id) =>
      catalogCollectionIds.has(id),
    )) {
      if (!requestedCollectionIds.has(collectionId)) {
        setCollectionVisibility(collectionId, false);
      }
    }

    const applySharedUrl = async () => {
      const downloadResults = await Promise.all(
        sharedCollectionIdsFromUrl.map((collectionId) =>
          downloadCollection(collectionId),
        ),
      );

      if (isCancelled) return;

      if (downloadResults.some((result) => !result)) {
        sharedUrlFocusRequestedSignatureRef.current = null;
        setSharedUrlCollectionsReadySignature(null);
        lastAppliedSharedUrlSignatureRef.current = sharedUrlSignature;
        setIsApplyingSharedUrl(false);
        return;
      }

      setSharedUrlCollectionsReadySignature(sharedUrlSignature);
    };

    void applySharedUrl();

    return () => {
      isCancelled = true;
    };
  }, [
    downloadCollection,
    setCollectionVisibility,
    sharedEventIdFromUrl,
    sharedCollectionIdsFromUrl,
    sharedUrlSignature,
    visibleCollectionIds,
  ]);

  useEffect(() => {
    if (!isApplyingSharedUrl) {
      return;
    }

    if (sharedUrlCollectionsReadySignature !== sharedUrlSignature) {
      return;
    }

    const hasRequestedCollectionsLoaded = sharedCollectionIdsFromUrl.every(
      (collectionId) =>
        Object.prototype.hasOwnProperty.call(
          collectionEventsById,
          collectionId,
        ),
    );
    const hasRequestedCollectionsVisible = sharedCollectionIdsFromUrl.every(
      (collectionId) => visibleCollectionIds.includes(collectionId),
    );

    if (!hasRequestedCollectionsLoaded || !hasRequestedCollectionsVisible) {
      return;
    }

    if (sharedEventIdFromUrl) {
      const sharedEvent = findEventByIdInCollections(
        collectionEventsById,
        sharedEventIdFromUrl,
      );

      if (!sharedEvent) {
        sharedUrlFocusRequestedSignatureRef.current = null;
        setSharedUrlCollectionsReadySignature(null);
        lastAppliedSharedUrlSignatureRef.current = sharedUrlSignature;
        setIsApplyingSharedUrl(false);
        return;
      }

      if (sharedUrlFocusRequestedSignatureRef.current !== sharedUrlSignature) {
        sharedUrlFocusRequestedSignatureRef.current = sharedUrlSignature;
        previewEvent(sharedEvent.id);

        if (sharedUrlFocusFrameRef.current !== null) {
          window.cancelAnimationFrame(sharedUrlFocusFrameRef.current);
        }

        sharedUrlFocusFrameRef.current = window.requestAnimationFrame(() => {
          sharedUrlFocusFrameRef.current = null;
          handleFocusEvent(sharedEvent);
        });
      }

      if (selectedEventId !== sharedEvent.id) {
        return;
      }
    }

    sharedUrlFocusRequestedSignatureRef.current = null;
    setSharedUrlCollectionsReadySignature(null);
    lastAppliedSharedUrlSignatureRef.current = sharedUrlSignature;
    setIsApplyingSharedUrl(false);
  }, [
    collectionEventsById,
    handleFocusEvent,
    isApplyingSharedUrl,
    previewEvent,
    selectedEventId,
    sharedCollectionIdsFromUrl,
    sharedEventIdFromUrl,
    sharedUrlCollectionsReadySignature,
    sharedUrlSignature,
    visibleCollectionIds,
  ]);

  useEffect(
    () => () => {
      if (sharedUrlFocusFrameRef.current !== null) {
        window.cancelAnimationFrame(sharedUrlFocusFrameRef.current);
      }
    },
    [],
  );

  // Keyboard navigation for the canvas. Read through a ref so the listener is
  // bound once instead of on every render of this very busy component.
  const keyboardContextRef = useRef({
    orientation: effectiveTimelineOrientation,
    verticalTimeDirection,
    selectedEventNeighbors,
    handleAutoFit,
    handleAutoFitRange,
    handleFocusEvent,
  });
  keyboardContextRef.current = {
    orientation: effectiveTimelineOrientation,
    verticalTimeDirection,
    selectedEventNeighbors,
    handleAutoFit,
    handleAutoFitRange,
    handleFocusEvent,
  };

  const keyboardCameraTargetRef = useRef<{
    centerYear: number;
    zoom: number;
    orientation: string;
    at: number;
  } | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (isEditableKeyTarget(event.target as HTMLElement | null)) return;
      // Any open modal owns the keyboard.
      if (document.querySelector("[aria-modal='true']")) return;

      const context = keyboardContextRef.current;
      const action = getTimelineKeyAction(event, context.orientation);
      if (!action) return;

      // Arrow keys on a focused button/link inside a floating panel belong to
      // that panel; only steal them from the page itself or the canvas.
      const target = event.target as HTMLElement | null;
      const isArrow = event.key.startsWith("Arrow");
      if (
        isArrow &&
        target &&
        target !== document.body &&
        !containerRef.current?.contains(target)
      ) {
        return;
      }

      switch (action) {
        case "help":
          event.preventDefault();
          setIsShortcutsDialogOpen(true);
          return;
        case "search":
          event.preventDefault();
          setSearchOpenRequest((value) => value + 1);
          return;
        case "fitAll":
          event.preventDefault();
          context.handleAutoFit();
          return;
        case "previousEvent":
        case "nextEvent": {
          const neighbor =
            action === "previousEvent"
              ? context.selectedEventNeighbors.previousEvent
              : context.selectedEventNeighbors.nextEvent;
          if (neighbor) {
            event.preventDefault();
            context.handleFocusEvent(neighbor);
          }
          return;
        }
        default: {
          const container = containerRef.current;
          if (!container) return;
          const primarySize =
            context.orientation === "horizontal"
              ? container.clientWidth
              : container.clientHeight;
          const axisDirection =
            context.orientation === "vertical" &&
            context.verticalTimeDirection === "up"
              ? -1
              : 1;
          // Repeated presses chain from the previous key's target rather than
          // the mid-animation camera, so holding a key keeps a steady pace.
          const now = performance.now();
          const pending = keyboardCameraTargetRef.current;
          const isChained =
            pending !== null &&
            now - pending.at < 650 &&
            pending.orientation === context.orientation;
          const zoomValue = isChained
            ? pending.zoom
            : Math.exp(currentLogZoom.get());
          const centerYear = isChained
            ? pending.centerYear
            : focusYear.get() +
              (primarySize / 2 - focusPixel.get()) /
                (zoomValue * axisDirection);
          const range = getKeyboardCameraRange(
            action,
            {
              centerYear,
              zoom: zoomValue,
              primarySize,
              axisDirection,
              fitFraction: 1 - CAMERA_FIT_PADDING * 2,
            },
            { large: event.shiftKey },
          );
          if (!range) return;
          event.preventDefault();
          const fitFraction = 1 - CAMERA_FIT_PADDING * 2;
          keyboardCameraTargetRef.current = {
            centerYear: (range.startYear + range.endYear) / 2,
            // Mirrors the fit's own clamp loosely; the viewport clamps for real.
            zoom: Math.min(
              MAX_ZOOM,
              Math.max(
                MIN_ZOOM,
                (primarySize * fitFraction) / (range.endYear - range.startYear),
              ),
            ),
            orientation: context.orientation,
            at: now,
          };
          context.handleAutoFitRange(range);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [currentLogZoom, focusPixel, focusYear]);

  useEffect(() => {
    if (!sharedSpatialMapping) return;
    setSpatialMapping(sharedSpatialMapping);
  }, [setSpatialMapping, sharedSpatialMapping]);

  useEffect(() => {
    if (!hasPendingSyncableChanges) {
      return;
    }

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [hasPendingSyncableChanges]);


  // Sidebar is memoized; Timeline re-renders on every tick/label update while
  // zooming, so hand it stable props or the memo is worthless.
  const sidebarSyncableCollectionIds = useMemo(
    () => Array.from(catalogCollectionIds),
    [catalogCollectionIds],
  );
  const handleSidebarOpenSyncPanel = useStableCallback(() =>
    openOverlayPanel("sync"),
  );
  const handleSidebarEditEvent = useStableCallback((event: Event) => {
    openEventEditor(event.id);
  });
  const handleSidebarDeleteEvent = useStableCallback(handleDeleteTimelineEvent);
  const handleSidebarAddEvent = useStableCallback(handleStartAddEvent);
  const handleSidebarImportCollections = useStableCallback(
    handleImportCollectionFile,
  );
  const handleSidebarExportCollection = useStableCallback(
    handleExportCollection,
  );
  const handleSidebarEditCollection = useStableCallback(handleEditCollection);
  const handleSidebarBackToLanding = useStableCallback(onBackToLanding);

  return (
    // Every motion-driven panel/dialog below honours the OS "reduce motion"
    // setting; the canvas camera is direct manipulation and stays as is.
    <MotionConfig reducedMotion="user">
      {isDraggingFile && (
        <div
          onDragEnter={handleFileDragEnter}
          onDragOver={handleFileDragOver}
          onDragLeave={handleFileDragLeave}
          onDrop={handleFileDrop}
          className="pointer-events-none fixed inset-0 z-[200] flex items-center justify-center"
        >
          <div className="pointer-events-auto flex h-full w-full items-center justify-center rounded-[2rem] border-2 border-dashed border-emerald-400/70 bg-emerald-950/85 backdrop-blur-sm">
            <div className="flex flex-col items-center gap-4 text-center">
              <div className="flex h-20 w-20 items-center justify-center rounded-full border-2 border-emerald-400/50 bg-emerald-500/15">
                <FileText size={36} className="text-emerald-300" />
              </div>
              <div>
                <div className="text-[1.15rem] font-semibold text-emerald-100">
                  {t("dropToImportTitle")}
                </div>
                <div className="mt-1 text-[0.85rem] text-emerald-300/70">
                  {t("dropToImportDescription")}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      <div
        onDragEnter={handleFileDragEnter}
        onDragOver={handleFileDragOver}
        onDragLeave={handleFileDragLeave}
        onDrop={handleFileDrop}
        className="contents"
      >
        <Sidebar
          collections={collections}
          syncableCollectionIds={sidebarSyncableCollectionIds}
          editableCollectionIds={editableCollectionIds}
          onOpenSyncPanel={handleSidebarOpenSyncPanel}
          onEditEvent={handleSidebarEditEvent}
          onDeleteEvent={handleSidebarDeleteEvent}
          onAddEvent={handleSidebarAddEvent}
          onAddCollection={openCollectionCreator}
          onImportCollections={handleSidebarImportCollections}
          onExportCollection={handleSidebarExportCollection}
          onEditCollection={handleSidebarEditCollection}
          onUpdateCollectionEvents={replaceCollectionEvents}
          onBackToLanding={handleSidebarBackToLanding}
        />

        {shouldShowEmptyTimelineGuidance ? (
          <TimelineGuidanceOverlay
            eyebrow={t("timelineEmpty")}
            title={
              hiddenDownloadedCollectionIds.length > 0
                ? t("nothingVisible")
                : downloadedCollectionIds.length > 0
                  ? t("visibleTimelineEmpty")
                  : t("welcomeTimeline")
            }
            description={
              hiddenDownloadedCollectionIds.length > 0
                ? t("nothingVisibleDescription", {
                    count: hiddenDownloadedCollectionIds.length,
                  })
                : downloadedCollectionIds.length > 0
                  ? t("visibleTimelineEmptyDescription")
                  : t("welcomeTimelineDescription")
            }
            actions={[
              {
                label:
                  downloadedCollectionIds.length > 0 ||
                  hiddenDownloadedCollectionIds.length > 0
                    ? t("openCollections")
                    : t("browseCollections"),
                icon: <FolderOpen size={16} />,
                onClick:
                  downloadedCollectionIds.length > 0 ||
                  hiddenDownloadedCollectionIds.length > 0
                    ? openSidebar
                    : openSidebarExplore,
              },
              {
                label: t("newEvent"),
                icon: <Plus size={16} />,
                onClick: () => {
                  handleStartAddEvent();
                },
                tone: "secondary",
              },
            ]}
          />
        ) : null}

        <TimelineFirstRunHint
          isSuppressed={
            shouldShowEmptyTimelineGuidance ||
            isViewportBeforeBigBang ||
            overlayPanel !== null ||
            isSidebarOpen ||
            isShortcutsDialogOpen
          }
        />

        {isViewportBeforeBigBang ? (
          <TimelineGuidanceOverlay
            eyebrow={t("beyondBigBang")}
            position="top"
            title={t("beyondBigBangTitle")}
            description={t("beyondBigBangDescription")}
            actions={[
              {
                label: t("returnToBigBang"),
                onClick: handleFocusBigBang,
              },
            ]}
          />
        ) : null}

        <TimelineCanvasViewport
          theme={theme}
          language={language}
          containerRef={containerRef}
          backgroundLayer={
            spatialMapping.enabled || isSpatialAnchorPickMode ? (
              <Suspense fallback={null}>
                <LazyTimelineSpatialBackground
                  focusPixel={focusPixel}
                  focusYear={focusYear}
                  zoom={zoom}
                  orientation={effectiveTimelineOrientation}
                  verticalTimeDirection={verticalTimeDirection}
                  mapping={spatialMapping}
                  isAnchorPickMode={isSpatialAnchorPickMode}
                  onStartPickMode={startSpatialAnchorPickMode}
                  onCancelPick={stopSpatialAnchorPickMode}
                  onPickAnchor={(year, lat, lng, metersPerYear) => {
                    setSpatialMapping({
                      enabled: true,
                      metersPerYear,
                      ...createSpatialAnchorFromViewport(year, lat, lng),
                    });
                    stopSpatialAnchorPickMode();
                  }}
                />
              </Suspense>
            ) : null
          }
          isInteractionDisabled={isSpatialAnchorPickMode}
          focusPixel={focusPixel}
          focusYear={focusYear}
          zoom={zoom}
          orientation={effectiveTimelineOrientation}
          verticalTimeDirection={verticalTimeDirection}
          ticks={ticks}
          timelineEvents={renderedTimelineEvents}
          collapsedGroups={collapsedGroups}
          expandedCollapsedGroup={expandedCollapsedGroup}
          visibleBounds={visibleBounds}
          eventLayouts={eventLayouts}
          focusedEventId={selectedEventInfo?.id ?? null}
          rulerEvent={isRulerActive ? selectedEventInfo : null}
          eventAccentColors={eventAccentColors}
          layoutMode={timelineLayoutMode}
          timelineLanes={timelineLanes}
          onRenderFrame={recordRenderFrame}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          consumeClickSuppression={consumeClickSuppression}
          onFocusBigBang={handleFocusBigBang}
          onFocusEvent={handleFocusEvent}
          onFocusCollapsedGroup={handleFocusCollapsedGroup}
        />

        <Toolbar
          logicFps={logicFps}
          renderFps={renderFps}
          zoomRangeLabel={zoomRangeLabel}
          visibleCollectionCount={visibleCollectionIds.length}
          onOpenCollections={openSidebar}
          onOpenControlCenter={() => openOverlayPanel("settings")}
        />
        <ControlCenterPanel
          isOpen={isSettingsPanelOpen}
          theme={theme}
          onOpenSyncPanel={() => setOverlayPanel("sync")}
          onShare={() => setOverlayPanel("share")}
          onToggleTheme={onToggleTheme}
          onOpenSpatialPanel={() => setOverlayPanel("spatial")}
          onOpenShortcuts={() => {
            closeOverlayPanel();
            setIsShortcutsDialogOpen(true);
          }}
          onClose={closeOverlayPanel}
        />
        <KeyboardShortcutsDialog
          isOpen={isShortcutsDialogOpen}
          onClose={() => setIsShortcutsDialogOpen(false)}
        />
        <SpatialSettingsPanel
          isOpen={isSpatialSettingsPanelOpen}
          currentFocusYear={focusYear.get()}
          onClose={closeOverlayPanel}
        />
        <SyncPanel
          isOpen={isSyncPanelOpen}
          isBusy={isSyncBusy}
          progressStep={syncProgressStep}
          onConnect={handleConnectSync}
          onDisconnect={handleDisconnectSync}
          onBackupToDrive={handleBackupToDrive}
          onRestoreFromDrive={handleRestoreFromDrive}
          onClose={closeOverlayPanel}
        />

        <Controller
          searchOpenRequest={searchOpenRequest}
          zoomRangeLabel={zoomRangeLabel}
          searchableEvents={timelineEvents}
          selectedEvent={selectedEventInfo}
          previousEvent={selectedEventNeighbors.previousEvent}
          nextEvent={selectedEventNeighbors.nextEvent}
          visibleCollections={visibleCollections}
          collectionEventsById={collectionEventsById}
          isRulerActive={isRulerActive}
          isSelectedEventDimmed={isSelectedEventDimmed}
          onToggleSelectedEventDimmed={handleToggleSelectedEventDimmed}
          onQuickZoom={handleQuickZoom}
          onJumpToDate={handleJumpToDate}
          onSearchSelect={handleFocusEvent}
          onEditEvent={(event) => {
            openEventEditor(event.id);
          }}
          onDeleteEvent={handleDeleteTimelineEvent}
          onAutoFitAll={() => handleAutoFit()}
          onAutoFitRange={handleAutoFitRange}
          onFocusSelectedEvent={() => {
            if (selectedEventInfo) {
              handleFocusEvent(selectedEventInfo);
            }
          }}
          onEditSelectedEvent={() => {
            if (selectedEventInfo) {
              openEventEditor(selectedEventInfo.id);
            }
          }}
          onDeleteSelectedEvent={() => {
            if (selectedEventInfo) {
              handleDeleteTimelineEvent(selectedEventInfo);
            }
          }}
          onToggleSelectedEventRuler={() => {
            setIsRulerActive(!isRulerActive);
          }}
          onCloseSelectedEvent={clearFocusedEventFromViewport}
          onStartAddEvent={() => handleStartAddEvent()}
          timelineOrientation={effectiveTimelineOrientation}
          timelineLayoutMode={timelineLayoutMode}
          onTimelineLayoutModeChange={setTimelineLayoutMode}
          onTimelineOrientationChange={setTimelineOrientation}
          timelineOrientationAuto={timelineOrientationAuto}
          onTimelineOrientationAutoChange={setTimelineOrientationAuto}
          verticalWheelBehavior={verticalWheelBehavior}
          onVerticalWheelBehaviorChange={setVerticalWheelBehavior}
          verticalTimeDirection={verticalTimeDirection}
          onVerticalTimeDirectionChange={setVerticalTimeDirection}
        />

        {selectedEventInfo && !isSpatialAnchorPickMode && (
          <EventInfoPanel
            event={selectedEventInfo}
            previousEvent={selectedEventNeighbors.previousEvent}
            nextEvent={selectedEventNeighbors.nextEvent}
            isRulerActive={isRulerActive}
            isDimmed={isSelectedEventDimmed}
            isCollapsed={isEventInfoCollapsed}
            hideOnMobile
            onFocus={() => {
              handleFocusEvent(selectedEventInfo);
            }}
            onEdit={() => {
              openEventEditor(selectedEventInfo.id);
            }}
            onDelete={() => handleDeleteTimelineEvent(selectedEventInfo)}
            onSelectPreviousEvent={() => {
              if (selectedEventNeighbors.previousEvent) {
                handleFocusEvent(selectedEventNeighbors.previousEvent);
              }
            }}
            onSelectNextEvent={() => {
              if (selectedEventNeighbors.nextEvent) {
                handleFocusEvent(selectedEventNeighbors.nextEvent);
              }
            }}
            onToggleRuler={() => {
              setIsRulerActive(!isRulerActive);
            }}
            onToggleDimmed={handleToggleSelectedEventDimmed}
            onToggleCollapsed={() => {
              toggleEventInfoCollapsed();
            }}
            onClose={clearFocusedEventFromViewport}
          />
        )}

        {editingEvent && (
          <EventEditor
            mode="edit"
            event={editingEvent}
            willForkCollection={willForkCollection(
              findEventCollectionId(editingEvent.id),
            )}
            onSave={handleUpdateEvent}
            onClose={closeEventEditor}
          />
        )}

        {addingEvent && draftEventForCreate && (
          <EventEditor
            mode="create"
            event={draftEventForCreate}
            availableCollections={writableCollections}
            isCatalogCollection={willForkCollection}
            initialCollectionId={addingCollectionId}
            onAddCollection={openCollectionCreator}
            onSave={handleCreateEvent}
            onClose={handleCloseAddEvent}
          />
        )}

        {isCreatingCollection && (
          <CollectionEditor
            mode="create"
            onSubmit={handleCreateNewCollection}
            onClose={handleCloseImportDialog}
            title={
              pendingImportEvents ? t("newCollectionForImport") : undefined
            }
          />
        )}

        {editingCollection && (
          <CollectionEditor
            mode="edit"
            initialValue={{
              emoji: editingCollection.emoji,
              name: editingCollection.name,
              description: editingCollection.description,
            }}
            onSubmit={handleUpdateExistingCollection}
            onClose={() => setEditingCollection(null)}
          />
        )}

        {shareModalOpen && (
          <ShareModal
            focusYear={focusYear.get()}
            logZoom={currentLogZoom.get()}
            selectedEventId={shareableSelectedEventId}
            visibleCollectionIds={shareableVisibleCollectionIds}
            collectionNames={Object.fromEntries(
              shareableVisibleCollectionIds.map((id) => {
                const collection = collections.find((c) => c.id === id);
                return [id, collection?.name ?? id];
              }),
            )}
            onGenerateUrl={(opts) =>
              generateShareUrl({
                // Website is always included — share links always open timeline directly
                includeWebsite: true,
                includeCollections: opts.includeCollections,
                includeSelectedEvent: opts.includeSelectedEvent,
                includeViewport: opts.includeViewport,
                // Only syncable collections can be restored from ?c= URL param.
                // Local collections are persisted separately in localStorage.
                collectionIds: shareableVisibleCollectionIds,
                focusYear: focusYear.get(),
                logZoom: currentLogZoom.get(),
                orientation: effectiveTimelineOrientation,
                spatialMapping,
                overrideEventId: opts.includeSelectedEvent
                  ? shareableSelectedEventId
                  : null,
              })
            }
            onClose={closeOverlayPanel}
          />
        )}

        <ConfirmDialog
          isOpen={Boolean(confirmDialog)}
          title={confirmDialog?.title ?? ""}
          description={confirmDialog?.description ?? ""}
          confirmLabel={confirmDialog?.confirmLabel}
          cancelLabel={confirmDialog?.cancelLabel}
          tone={confirmDialog?.tone}
          onConfirm={handleConfirmDialog}
          onCancel={handleCloseConfirmDialog}
        />

        <BackupModeDialog
          isOpen={Boolean(backupModeDialog)}
          collectionNames={backupModeDialog?.collectionNames ?? []}
          onOverwrite={() => {
            const dialog = backupModeDialog;
            setBackupModeDialog(null);
            if (!dialog) {
              return;
            }
            void runBackupToDrive({
              backupMode: "overwrite",
              remoteSnapshotOverride: dialog.remoteSnapshot,
            });
          }}
          onMerge={() => {
            const dialog = backupModeDialog;
            setBackupModeDialog(null);
            if (!dialog) {
              return;
            }
            void runBackupToDrive({
              backupMode: "merge",
              remoteSnapshotOverride: dialog.remoteSnapshot,
            });
          }}
          onCancel={() => {
            setBackupModeDialog(null);
          }}
        />

        <ConfirmDialog
          isOpen={Boolean(importError)}
          title={t("importFailedTitle")}
          description={importError ?? ""}
          confirmLabel={t("ok")}
          cancelLabel={t("close")}
          onConfirm={() => setImportError(null)}
          onCancel={() => setImportError(null)}
        />

        {pendingImportDialog && (
          <ImportEventsDialog
            eventCount={pendingImportEvents?.length ?? 0}
            collections={writableCollections}
            onImportToCollection={handleImportEventsToCollection}
            onCreateNewCollection={() => {
              setPendingImportDialog(false);
              openCollectionCreator();
            }}
            onCancel={handleCloseImportDialog}
          />
        )}

        <WarpOverlay
          isWarping={isWarping}
          mode={warpMode}
          direction={warpDirection}
          theme={theme}
          zoom={zoom}
          orientation={effectiveTimelineOrientation}
          zoomPivot={warpPivot}
          zoomPivotIsExact={isWarpPivotExact}
        />
      </div>
    </MotionConfig>
  );
};
