// Thin monochrome line icons, drawn on a 24 grid. Decorative: the button carries the label.
import type { ReactNode } from 'react'
import { PROVIDER_LOGOS } from './providerLogos.js'
import type { TeamIconId } from '../../shared/views.js'

function Icon({ size = 18, children }: { size?: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  )
}

type P = { size?: number }

/** An AI's own logo; any other API connection gets a plain ring. */
export const ProviderMark = ({ provider, size = 14 }: P & { provider: string }) => {
  const logo = PROVIDER_LOGOS[provider]
  return (
    <svg className="provider-mark" width={size} height={size} viewBox={logo?.box ?? '0 0 24 24'} fill={logo?.color ?? 'currentColor'} aria-hidden="true">
      {logo ? logo.d.map((d) => <path key={d} d={d} {...(logo.evenOdd && { fillRule: 'evenodd', clipRule: 'evenodd' })} />)
        : <circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" strokeWidth={2} />}
    </svg>
  )
}

/** The OpenWizard hat, filled in the current text color so it follows the theme. */
export const WizardMark = ({ size = 22, className }: P & { className?: string }) => (
  <svg className={className} width={size} height={size * (73 / 92)} viewBox="18 24 92 73" fill="currentColor" aria-hidden="true">
    <path fillRule="evenodd" d="M37 86L59 31C61 26 66 24 71 26L95 37C97.5 38.2 96.6 42 93.8 42H81L93 86Z M64 52L66.8 59.2L74 62L66.8 64.8L64 72L61.2 64.8L54 62L61.2 59.2Z" />
    <rect x="18" y="84" width="92" height="13" rx="6.5" />
  </svg>
)

export const ChatIcon = (p: P) => (
  <Icon {...p}>
    <path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-9l-5 4V6a1 1 0 0 1 1-1z" />
  </Icon>
)

export const BrainIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="6" cy="7" r="2.5" />
    <circle cx="18" cy="6" r="2" />
    <circle cx="16" cy="17" r="3" />
    <circle cx="6" cy="18" r="1.8" />
    <path d="M8.4 7.6 16 6.4M7.8 9.1l6.1 6M17.7 8l-1.2 6M7.8 18l5.2-.6" />
  </Icon>
)

export const ArchiveIcon = (p: P) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="4" rx="1" />
    <path d="M5 8.5v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-10M10 12.5h4" />
  </Icon>
)

export const ChartIcon = (p: P) => (
  <Icon {...p}>
    <path d="M4 20h16M7 16v-5M12 16V6M17 16v-8" />
  </Icon>
)

export const RoutinesIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 8v4l2.5 2.5" />
  </Icon>
)

export const BotIcon = (p: P) => (
  <Icon {...p}>
    <rect x="4.5" y="7.5" width="15" height="11.5" rx="3" />
    <path d="M12 4v3.5M9.5 13h.01M14.5 13h.01M9.5 16h5" />
  </Icon>
)

/** Settings: a gear, the sign everyone reads as "configurações". */
export const SettingsIcon = (p: P) => (
  <Icon {...p}>
    <path d="M10.3 3.6a1.8 1.8 0 0 1 3.4 0l.3.9a1.8 1.8 0 0 0 2.4 1l.9-.4a1.8 1.8 0 0 1 2.4 2.4l-.4.9a1.8 1.8 0 0 0 1 2.4l.9.3a1.8 1.8 0 0 1 0 3.4l-.9.3a1.8 1.8 0 0 0-1 2.4l.4.9a1.8 1.8 0 0 1-2.4 2.4l-.9-.4a1.8 1.8 0 0 0-2.4 1l-.3.9a1.8 1.8 0 0 1-3.4 0l-.3-.9a1.8 1.8 0 0 0-2.4-1l-.9.4a1.8 1.8 0 0 1-2.4-2.4l.4-.9a1.8 1.8 0 0 0-1-2.4l-.9-.3a1.8 1.8 0 0 1 0-3.4l.9-.3a1.8 1.8 0 0 0 1-2.4l-.4-.9a1.8 1.8 0 0 1 2.4-2.4l.9.4a1.8 1.8 0 0 0 2.4-1z" />
    <circle cx="12" cy="12" r="3" />
  </Icon>
)
/** Sliders: tuning something (the Provedores page). */
export const SlidersIcon = (p: P) => (
  <Icon {...p}>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <circle cx="15" cy="7" r="2" />
    <circle cx="9" cy="17" r="2" />
  </Icon>
)

export const SearchIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="11" cy="11" r="6" />
    <path d="m20 20-4.5-4.5" />
  </Icon>
)

export const BackIcon = (p: P) => (
  <Icon {...p}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </Icon>
)

export const ForwardIcon = (p: P) => (
  <Icon {...p}>
    <path d="M5 12h14M13 6l6 6-6 6" />
  </Icon>
)

export const ListFilterIcon = (p: P) => (
  <Icon {...p}>
    <path d="M4 7h16M7 12h10M10 17h4" />
  </Icon>
)

export const FolderPlusIcon = (p: P) => (
  <Icon {...p}>
    <path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h4l2 2h8A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z" />
    <path d="M12 10.5v5M9.5 13h5" />
  </Icon>
)

export const SquarePenIcon = (p: P) => (
  <Icon {...p}>
    <path d="M11.5 4.5H6a1.5 1.5 0 0 0-1.5 1.5v12A1.5 1.5 0 0 0 6 19.5h12a1.5 1.5 0 0 0 1.5-1.5v-5.5" />
    <path d="M17.8 4.2a1.7 1.7 0 0 1 2.4 2.4L12.5 14.3 9 15l.7-3.5z" />
  </Icon>
)

export const KanbanIcon = (p: P) => (
  <Icon {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M3 8.5h18M9 4v16M15 4v16" />
    <rect x="4.8" y="10.8" width="2.4" height="3" rx="0.6" fill="currentColor" stroke="none" />
    <rect x="10.8" y="10.8" width="2.4" height="3" rx="0.6" fill="currentColor" stroke="none" />
    <rect x="10.8" y="15.2" width="2.4" height="2.6" rx="0.6" fill="currentColor" stroke="none" />
    <rect x="16.8" y="10.8" width="2.4" height="4.5" rx="0.6" fill="currentColor" stroke="none" />
  </Icon>
)

export const LaptopIcon = (p: P) => (
  <Icon {...p}>
    <rect x="4" y="5.5" width="16" height="10.5" rx="1.5" />
    <path d="M2.5 18.5h19" />
  </Icon>
)

export const NoProjectIcon = (p: P) => (
  <Icon {...p}>
    <rect x="4.5" y="4.5" width="15" height="15" rx="3" strokeDasharray="3 2.5" />
  </Icon>
)

export const ArrowUpIcon = (p: P) => (
  <Icon {...p}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </Icon>
)

export const CircleArrowUpIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 15.5v-7M8.8 11.7 12 8.5l3.2 3.2" />
  </Icon>
)

export const ChevronDownIcon = (p: P) => (
  <Icon {...p}>
    <path d="m7 10 5 5 5-5" />
  </Icon>
)

export const PanelRightIcon = (p: P) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M15 4.5v15" />
  </Icon>
)

export const PanelLeftIcon = (p: P) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M9 4.5v15" />
  </Icon>
)

export const PanelBottomIcon = (p: P) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M3.5 14.5h17" />
  </Icon>
)

export const ThreadPanelIcon = (p: P) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M7.5 9h9M7.5 12h9M7.5 15h6" />
  </Icon>
)

export const PaletteIcon = (p: P) => (
  <Icon {...p}>
    <path d="M12 4a8 8 0 1 0 0 16c1.1 0 1.6-.8 1.3-1.7-.4-1.1.2-2.3 1.4-2.3H17a3 3 0 0 0 3-3c0-5-3.6-9-8-9z" />
    <circle cx="8" cy="11" r="1" />
    <circle cx="11" cy="7.5" r="1" />
    <circle cx="15.5" cy="8.5" r="1" />
  </Icon>
)

// E2 set. ponytail: one helper per path set; the shapes are simple enough to read as markup.
const make = (d: ReactNode) => (p: P) => <Icon {...p}>{d}</Icon>
export const CopyIcon = make(<><rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" /></>)
export const CheckIcon = make(<path d="m5 12.5 4.5 4.5L19 7.5" />)
export const SpeakerIcon = make(<><path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3z" /><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" /></>)
export const SpeakerOffIcon = make(<><path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3z" /><path d="m16 10 4 4M20 10l-4 4" /></>)
export const StopIcon = make(<rect x="7" y="7" width="10" height="10" rx="1.5" />)
export const PaperclipIcon = make(<path d="m19 11.5-7.1 7.1a4.5 4.5 0 0 1-6.4-6.4l7.4-7.4a3 3 0 0 1 4.2 4.2l-7.1 7.1a1.5 1.5 0 0 1-2.1-2.1l6.4-6.4" />)
export const XIcon = make(<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />)
export const TerminalIcon = make(<><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4" /></>)
export const PencilIcon = make(<><path d="M15.5 5.5l3 3L9 18l-4 1 1-4z" /><path d="m13.5 7.5 3 3" /></>)
export const FilePlusIcon = make(<><path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5z" /><path d="M13.5 3.5v5h5M12 11.5v6M9 14.5h6" /></>)
export const EyeIcon = make(<><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.5" /></>)
export const GlobeIcon = make(<><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5z" /></>)
export const RobotIcon = make(<><rect x="5" y="8" width="14" height="11" rx="2.5" /><path d="M12 4.5V8M9.5 13v1M14.5 13v1M3 12.5v3M21 12.5v3" /></>)
export const PlugIcon = make(<path d="M9 3.5v4M15 3.5v4M6.5 7.5h11V11a5.5 5.5 0 0 1-11 0zM12 16.5v4" />)
export const HammerIcon = make(<><path d="m14 6.5-9.5 9.5a1.8 1.8 0 0 0 2.5 2.5l9.5-9.5" /><path d="m12.5 5 3-1.5 5 5-1.5 3-2-2-2 .5-3-3 .5-2z" /></>)
export const BanIcon = make(<><circle cx="12" cy="12" r="8.5" /><path d="m6 6 12 12" /></>)
export const TrashIcon = make(<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 10.5v6M14 10.5v6" />)
export const ChevronRightIcon = make(<path d="m10 7 5 5-5 5" />)
export const ChevronLeftIcon = make(<path d="m14 7-5 5 5 5" />)
export const ArrowDownIcon = make(<path d="M12 5v14M6 13l6 6 6-6" />)
export const MoreIcon = make(<><circle cx="6" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="18" cy="12" r="1" /></>)
export const AlertIcon = make(<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5v5.5M12 16.2v.3" /></>)
export const GaugeIcon = make(<><path d="M4.5 16.5a8 8 0 1 1 15 0" /><path d="m12 13 3.5-4" /><circle cx="12" cy="13.5" r="1" /></>)

// E3 set.
export const SteerIcon = make(<path d="M5 19c0-7 4-11 11-11h3M15 4l4 4-4 4" />)
export const ListChecksIcon = make(<path d="M10 6h10M10 12h10M10 18h10M3.5 6l1.5 1.5L7.5 5M3.5 12l1.5 1.5 2.5-2.5M3.5 18l1.5 1.5 2.5-2.5" />)
export const RotateCcwIcon = make(<><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" /><path d="M4.5 4.5V9H9" /></>)
export const GitForkIcon = make(<><circle cx="6.5" cy="5.5" r="2" /><circle cx="17.5" cy="5.5" r="2" /><circle cx="12" cy="18.5" r="2" /><path d="M6.5 7.5v1a3 3 0 0 0 3 3h5a3 3 0 0 0 3-3v-1M12 11.5v5" /></>)
export const GitBranchIcon = make(<><circle cx="6.5" cy="5.5" r="2" /><circle cx="6.5" cy="18.5" r="2" /><circle cx="17.5" cy="7.5" r="2" /><path d="M6.5 7.5v9M17.5 9.5c0 4-5 4-11 7" /></>)
export const PullRequestIcon = make(<><circle cx="6.5" cy="5.5" r="2" /><circle cx="6.5" cy="18.5" r="2" /><circle cx="17.5" cy="18.5" r="2" /><path d="M6.5 7.5v9M17.5 16.5v-8a3 3 0 0 0-3-3H11.5m2-2-2 2 2 2" /></>)
export const FileDiffIcon = make(<><path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z" /><path d="M14 3.5V8h4.5M12 10v5M9.5 12.5h5M9.5 17h5" /></>)
export const CommentIcon = make(<path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 3.5V16H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />)
export const GripIcon = make(<><circle cx="9" cy="6" r="1" /><circle cx="15" cy="6" r="1" /><circle cx="9" cy="12" r="1" /><circle cx="15" cy="12" r="1" /><circle cx="9" cy="18" r="1" /><circle cx="15" cy="18" r="1" /></>)
export const LockIcon = make(<><rect x="5" y="10.5" width="14" height="9.5" rx="2" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></>)
export const ShieldIcon = make(<path d="M12 3.5 5.5 6.2v5.3c0 4.2 2.8 7.6 6.5 9 3.7-1.4 6.5-4.8 6.5-9V6.2z" />)
export const FileIcon = make(<><path d="M6.5 3.5h7l4 4v12a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" /><path d="M13.5 3.5v4h4" /></>)
export const FolderIcon = make(<path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h4l2 2h8A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z" />)
export const PlusIcon = make(<path d="M12 5v14M5 12h14" />)
// Mudanças toolbar.
export const RefreshIcon = make(<><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" /><path d="M19.5 4.5v3.5H16" /></>)
export const CollapseIcon = make(<path d="m8 4.5 4 4 4-4M8 19.5l4-4 4 4" />)
export const ExpandIcon = make(<path d="m8 8.5 4-4 4 4M8 15.5l4 4 4-4" />)
export const UnifiedIcon = make(<><rect x="4" y="4.5" width="16" height="15" rx="2" /><path d="M4 12h16" /></>)
export const SplitIcon = make(<><rect x="4" y="4.5" width="16" height="15" rx="2" /><path d="M12 4.5v15" /></>)
export const TreeIcon = make(<path d="M5 5h6M8 5v13h4M8 11h4M15 11h4M15 18h4" />)
export const FullscreenIcon = make(<path d="M14 4.5h5.5V10M10 19.5H4.5V14M19.5 4.5 13.5 10.5M4.5 19.5l6-6" />)
export const ExitFullscreenIcon = make(<path d="M13.5 4.5v6h6M10.5 19.5v-6h-6M13.5 10.5l6-6M10.5 13.5l-6 6" />)
export const ColumnsIcon = make(<><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M12 4.5v15" /></>)
export const PlayIcon = make(<path d="M8 5.5v13l10.5-6.5z" />)
export const HomeIcon = make(<><path d="M4.5 10.5 12 4.5l7.5 6" /><path d="M6.5 9v10a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9" /></>)
export const NoteIcon = make(<><path d="M5.5 4.5h13a1 1 0 0 1 1 1v9.5l-4.5 4.5H5.5a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1z" /><path d="M15 19.5V15h4.5M8.5 9h7M8.5 12.5h5" /></>)
export const MoonIcon = make(<path d="M20 13.5A8 8 0 0 1 10.5 4a8 8 0 1 0 9.5 9.5z" />)
export const SunIcon = make(<><circle cx="12" cy="12" r="4" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" /></>)
export const DownloadIcon = make(<><path d="M12 4.5v11M7.5 11.5 12 16l4.5-4.5M5 19.5h14" /></>)
export const ExternalLinkIcon = make(<><path d="M14 4.5h5.5V10M19.5 4.5 11 13M17.5 14v4a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V8A1.5 1.5 0 0 1 6 6.5h4" /></>)
export const ServerIcon = make(<><rect x="4" y="4.5" width="16" height="6.5" rx="1.5" /><rect x="4" y="13" width="16" height="6.5" rx="1.5" /><path d="M7.5 7.75h.01M7.5 16.25h.01M11 7.75h5.5M11 16.25h5.5" /></>)
export const DevicesIcon = make(<><rect x="3.5" y="5" width="13" height="10" rx="1.5" /><path d="M7.5 18.5h5M10 15v3.5" /><rect x="15.5" y="9.5" width="5" height="9" rx="1" /></>)
export const InfoIcon = make(<><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.5M12 7.8v.3" /></>)
export const BoardIcon = make(<><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9.5 4.5v15M15 4.5v15" /></>)
export const ListIcon = make(<path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11M4.5 6.5h.5M4.5 12h.5M4.5 17.5h.5" />)
export const PinIcon = make(<><path d="M12 17v4.5" /><path d="M9 4.5h6l-1 5.5 3 2.5v1.5H7v-1.5l3-2.5z" /></>)
export const CaptureIcon = make(<><circle cx="12" cy="12" r="7.5" /><circle cx="12" cy="12" r="3" /></>)
export const SnapShotIcon = make(<><path d="M4.5 8.5V6a1.5 1.5 0 0 1 1.5-1.5h2.5M15.5 4.5H18A1.5 1.5 0 0 1 19.5 6v2.5M19.5 15.5V18a1.5 1.5 0 0 1-1.5 1.5h-2.5M8.5 19.5H6A1.5 1.5 0 0 1 4.5 18v-2.5" /><rect x="8.5" y="8.5" width="7" height="7" rx="1.5" /></>)
export const CodeIcon = make(<path d="m8.5 7.5-4.5 4.5 4.5 4.5M15.5 7.5 20 12l-4.5 4.5M13.5 5.5l-3 13" />)
export const LinkIcon = make(<><path d="M10 13.5a4.5 4.5 0 0 0 6.4 0l2.1-2.1a4.5 4.5 0 0 0-6.4-6.4L10.8 6.3" /><path d="M14 10.5a4.5 4.5 0 0 0-6.4 0l-2.1 2.1a4.5 4.5 0 0 0 6.4 6.4l1.3-1.3" /></>)
export const KeyboardIcon = make(<><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M7 10h.01M11 10h.01M15 10h.01M17 10h.01M7.5 14h9" /></>)
export const FlaskIcon = make(<path d="M9.5 3.5h5M10.5 3.5v6L5.2 18.3a1.5 1.5 0 0 0 1.3 2.2h11a1.5 1.5 0 0 0 1.3-2.2L13.5 9.5v-6M7.6 14.5h8.8" />)
export const UsersIcon = make(<><circle cx="9" cy="8.5" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><circle cx="16.5" cy="9.5" r="2.3" /><path d="M16.5 14.5a4 4 0 0 1 4 4.5" /></>)
export const StarIcon = ({ size = 16, filled = false }: P & { filled?: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m12 3.5 2.7 5.5 6 .9-4.4 4.2 1 6-5.3-2.8-5.3 2.8 1-6-4.4-4.2 6-.9z" />
  </svg>
)

export type EffortLevel = 'low' | 'medium' | 'high'
export const EffortIcon = ({ level, size = 12 }: P & { level: EffortLevel }) => {
  const filled = level === 'low' ? 1 : level === 'high' ? 3 : 2
  return (
    <svg className="model-effort" width={size} height={size} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="1.5" y="7.5" width="2" height="3.5" rx="0.6" opacity={filled >= 1 ? 1 : 0.25} />
      <rect x="5" y="5" width="2" height="6" rx="0.6" opacity={filled >= 2 ? 1 : 0.25} />
      <rect x="8.5" y="2" width="2" height="9" rx="0.6" opacity={filled >= 3 ? 1 : 0.25} />
    </svg>
  )
}

const TEAM_ICON_PATHS: Record<TeamIconId, ReactNode> = {
  team: <><circle cx="9" cy="8" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0M15.5 5.3a3 3 0 0 1 0 5.4M17 14.2a5.5 5.5 0 0 1 3.5 4.8" /></>,
  code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14" />,
  product: <><path d="M12 3 4 7v10l8 4 8-4V7z" /><path d="m4 7 8 4 8-4M12 11v10" /></>,
  writing: <path d="M4 20l1-4.5L16.5 4a1.8 1.8 0 0 1 2.5 0l1 1a1.8 1.8 0 0 1 0 2.5L8.5 19zM14.5 6l3.5 3.5M13 20h7" />,
  data: <path d="M4 4v16h16M8.5 16v-4M13 16V8M17.5 16v-6" />,
  support: <><path d="M4.5 14v-2a7.5 7.5 0 0 1 15 0v2" /><rect x="3.5" y="13" width="4" height="6" rx="1.5" /><rect x="16.5" y="13" width="4" height="6" rx="1.5" /><path d="M18.5 19c0 1.5-2 2.3-4.5 2.3" /></>,
  compare: <><path d="M12 4v16M8 20h8M5 7l7-1.5L19 7" /><path d="m5 7-2.5 6.5a2.7 2.7 0 0 0 5 0zM19 7l-2.5 6.5a2.7 2.7 0 0 0 5 0z" /></>,
  design: <><path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.4 0 2-.9 2-1.8 0-1.5-1-1.7-1-2.9 0-.9.7-1.6 1.8-1.6H17a3.5 3.5 0 0 0 3.5-3.5C20.5 6.7 16.7 3.5 12 3.5z" /><path d="M7.5 12h.01M9.5 8h.01M14.5 8h.01" strokeWidth={2.5} /></>,
  launch: <><path d="M9 15c-.5-4.5 2-10 10.5-11.5C19.5 11 15 14.5 9 15z" /><path d="M10 10.5 5.5 11 3.5 14l5 1 1 5 3-2 .5-4M4 20l2.5-2.5" /></>,
  shield: <><path d="M12 3l7 3v5.5c0 4.5-3 7.7-7 9.5-4-1.8-7-5-7-9.5V6z" /><path d="m9 12 2.2 2.2L15.2 10" /></>,
}
export const TeamIcon = ({ icon = 'team', size }: P & { icon?: TeamIconId }) => <Icon size={size}>{TEAM_ICON_PATHS[icon]}</Icon>
