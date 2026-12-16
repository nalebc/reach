import reachMascot from "./assets/reach-mascot.svg";
import {
  memo,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { MotionContext } from "./motion";
import CourierActor from "./CourierActor";

export function ReachMark() {
  return (
    <svg viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <image href={reachMascot} width="64" height="64" />
    </svg>
  );
}

function Courier() {
  return (
    <g className="courier-sprite" shapeRendering="crispEdges">
      <path d="M-5 15H0V32H-5Z" fill="#586b86" />
      <g className="courier-bob">
        <path d="M4 3H22V7H26V21H22V25H4V21H0V7H4Z" fill="#e3e2dc" />
        <path d="M4 5H22V8H4Z" fill="#fffdf7" />
        <path d="M5 11H21V19H5Z" fill="#292a2d" />
        <path
          className="courier-eyes"
          d="M8 12H11V16H8ZM16 12H19V16H16Z"
          fill="#fff6dc"
        />
        <path d="M6 25H21V37H6Z" fill="#88a9d8" />
        <path d="M10 27H17V30H10Z" fill="#edf1fa" />
        <path
          className="courier-arm"
          d="M21 27H26V23H30V30H26V33H21Z"
          fill="#e3e2dc"
        />
      </g>
      <path
        className="courier-leg-one"
        d="M6 36H12V43H3V40H6Z"
        fill="#deeaff"
      />
      <path
        className="courier-leg-two"
        d="M16 36H22V40H25V43H16Z"
        fill="#a0b5d4"
      />
    </g>
  );
}
export function Computer({
  x,
  y,
  scale = 1,
  open = false,
}: {
  x: number;
  y: number;
  scale?: number;
  /** Leave the display see-through so a live screen can show beneath it. */
  open?: boolean;
}) {
  if (open)
    return (
      <g
        transform={`translate(${x} ${y}) scale(${scale})`}
        shapeRendering="crispEdges"
      >
        <path
          d="M8 0H164V5H169V112H3V5H8ZM15 13V99H157V13Z"
          fill="#95969a"
          fillRule="evenodd"
        />
        <path
          d="M9 7H163V105H9ZM15 13V99H157V13Z"
          fill="#151517"
          fillRule="evenodd"
        />
        <path d="M3 112H169L189 130V135H-17V130Z" fill="#c5c5c6" />
        <path d="M15 116H157L169 126H3Z" fill="#606167" />
        <path d="M65 127H106V131H65Z" fill="#eeeeef" />
        <path d="M-12 135H184V139H-12Z" fill="#737378" />
      </g>
    );
  return (
    <g
      transform={`translate(${x} ${y}) scale(${scale})`}
      shapeRendering="crispEdges"
    >
      <path d="M8 0H164V5H169V112H3V5H8Z" fill="#95969a" />
      <path d="M9 7H163V105H9Z" fill="#151517" />
      <path d="M15 13H157V99H15Z" fill="#232326" />
      <path d="M15 13H157V24H15Z" fill="#35353b" />
      <path
        d="M20 17H23V20H20ZM27 17H30V20H27ZM34 17H37V20H34Z"
        fill="#93add0"
      />
      <g className="pixel-screen-lines" fill="#b9d5ff">
        <path d="M27 41H31V45H35V49H31V53H27V49H31V45H27ZM39 53H51V56H39Z" />
        <path d="M27 67H70V70H27ZM27 76H59V79H27Z" opacity=".35" />
      </g>
      <g className="pixel-screen-window">
        <path d="M101 39H140V80H96V45H101Z" fill="#6182ae" />
        <path d="M102 49H134V74H102Z" fill="#b8cff0" />
        <path d="M107 57H128V60H107ZM107 64H122V67H107Z" fill="#567199" />
      </g>
      <path d="M3 112H169L189 130V135H-17V130Z" fill="#c5c5c6" />
      <path d="M15 116H157L169 126H3Z" fill="#606167" />
      <path d="M65 127H106V131H65Z" fill="#eeeeef" />
      <path d="M-12 135H184V139H-12Z" fill="#737378" />
      <path className="pixel-port" d="M0 99H7V106H0Z" fill="#c7deff" />
    </g>
  );
}

/** Small, code-native scene: no video download or animation library. */
export const ReachScene = memo(function ReachScene({
  mode = "journey",
  companion = true,
  className = "",
  connected = false,
  liveScreen = false,
  interactive = false,
}: {
  connected?: boolean;
  /** A live view of the computer is placed under the laptop's display. */
  liveScreen?: boolean;
  /** Home gives the mascot a separate, keyboard-accessible greeting button. */
  interactive?: boolean;
  mode?: "journey" | "computer" | "loading";
  companion?: boolean;
  className?: string;
}) {
  const motion = useContext(MotionContext);
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  const mascot = useRef<HTMLButtonElement>(null);
  const [reaction, setReaction] = useState(0);
  const [showHeart, setShowHeart] = useState(false);
  const [held, setHeld] = useState(false);
  const [focused, setFocused] = useState(false);
  const releasePress = useRef<ReturnType<typeof setTimeout>>(undefined);
  const clearHeart = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(
    () => () => {
      clearTimeout(releasePress.current);
      clearTimeout(clearHeart.current);
    },
    [],
  );
  const placeMascot = useCallback(({ x, y }: { x: number; y: number }) => {
    if (!mascot.current) return;
    mascot.current.style.left = `${x / 4}%`;
    mascot.current.style.top = `${(y + 40) / 2.75}%`;
  }, []);
  const sayHello = () => {
    clearTimeout(releasePress.current);
    clearTimeout(clearHeart.current);
    setHeld(false);
    setReaction((n) => n + 1);
    setShowHeart(true);
    clearHeart.current = setTimeout(() => setShowHeart(false), 1800);
  };
  const [finishFrom, setFinishFrom] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!connected) {
      setFinishFrom(null);
      return;
    }
    // Preserve the current walk position when a fast connection arrives midway.
    // Read once at handoff; CSS keeps all animation frames off the React loop.
    const courier = ref.current?.querySelector(".courier-travel");
    setFinishFrom(
      courier ? getComputedStyle(courier).transform : "translateX(106px)",
    );
  }, [connected]);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) =>
      setVisible(entry.isIntersecting),
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const playing =
    visible && motion.enabled && !motion.reduced && !motion.hidden;
  const single = mode === "computer";
  return (
    <div
      ref={ref}
      className={`reach-scene scene-${mode} ${playing ? "is-playing" : ""} ${connected && finishFrom ? "is-connected" : ""} ${className}`}
      style={
        { "--finish-from": finishFrom || "translateX(106px)" } as CSSProperties
      }
      aria-hidden={interactive ? undefined : true}
    >
      <svg
        aria-hidden="true"
        viewBox={single ? "0 -40 400 275" : "0 0 480 265"}
        fill="none"
      >
        <g className="scene-specks" fill="currentColor">
          {Array.from({ length: liveScreen ? 0 : 24 }, (_, i) => (
            <rect
              key={i}
              x={25 + ((i * 67) % (single ? 350 : 430))}
              y={22 + ((i * 37) % 160)}
              width={i % 3 ? 2 : 3}
              height={i % 3 ? 2 : 3}
              style={{ "--phase": `${i * -0.37}s` } as CSSProperties}
            />
          ))}
        </g>
        <path
          d={single ? "M25 212H375" : "M20 224H460"}
          stroke="currentColor"
          strokeOpacity=".16"
          strokeDasharray="2 5"
        />
        {single ? (
          <>
            <g shapeRendering="crispEdges" fill="#505056">
              <path d="M97 185H331V190H97ZM115 190H121V212H115ZM305 190H311V212H305Z" />
            </g>
            <Computer x={119} y={32} scale={1.1} open={liveScreen} />
            {companion && (
              <CourierActor
                playing={playing}
                welcome={interactive}
                reaction={reaction}
                held={held || focused}
                onPosition={interactive ? placeMascot : undefined}
              />
            )}
          </>
        ) : (
          <>
            <g shapeRendering="crispEdges">
              <path
                d="M37 146H76V151H81V214H76V219H37V214H32V151H37Z"
                fill="#a0b5d4"
              />
              <path d="M37 153H76V209H37Z" fill="#292a2d" />
              <path d="M48 149H65V152H48Z" fill="#292a2d" />
              <g className="phone-signal" fill="#e3e2dc">
                <path d="M45 189H50V200H45ZM54 181H59V200H54ZM63 173H68V200H63Z" />
              </g>
            </g>
            <path
              d="M81 199H96V218H237V167H265"
              stroke="#586b86"
              strokeWidth="3"
            />
            <path
              className="courier-current"
              d="M81 199H96V218H237V167H265"
              stroke="#e3e2dc"
              strokeWidth="3"
              pathLength="100"
            />
            <Computer x={265} y={64} />
            <g className="courier-travel">
              <g transform="translate(111 175)">
                {mode === "loading" ? (
                  <CourierActor playing={playing} connecting />
                ) : (
                  <Courier />
                )}
                <path
                  d="M27 27H33V17H39V-8H44"
                  stroke="#e3e2dc"
                  strokeWidth="3"
                />
                <path d="M40 -12H48V-4H40Z" fill="#fffdf7" />
              </g>
            </g>
            <path
              className="courier-spark"
              d="M249 151V143M240 155L235 150M250 177V185"
              stroke="#a8cbff"
              strokeWidth="3"
            />
            <text x="56" y="248" textAnchor="middle">
              YOU, ANYWHERE
            </text>
            <text x="350" y="248" textAnchor="middle">
              YOUR COMPUTER
            </text>
          </>
        )}
      </svg>
      {single && companion && interactive && (
        <>
          <button
            ref={mascot}
            type="button"
            className="reach-mascot-button"
            aria-label="Say hello to Reach"
            title="Say hello to Reach"
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              clearTimeout(releasePress.current);
              setHeld(true);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={() => {
              releasePress.current = setTimeout(() => setHeld(false), 300);
            }}
            onPointerCancel={() => {
              clearTimeout(releasePress.current);
              setHeld(false);
            }}
            onFocus={(event) =>
              setFocused(event.currentTarget.matches(":focus-visible"))
            }
            onBlur={() => setFocused(false)}
            onClick={sayHello}
          >
            {showHeart && (
              <span key={reaction} className="reach-mascot-heart" aria-hidden="true">
                <svg viewBox="0 0 16 16">
                  <path
                    d="M2 3h4v2h4V3h4v2h2v5h-2v2h-2v2h-2v2H6v-2H4v-2H2v-2H0V5h2Z"
                    fill="currentColor"
                  />
                </svg>
              </span>
            )}
          </button>
          <span className="reach-mascot-feedback" role="status">
            {showHeart ? "Reach says hello!" : ""}
          </span>
        </>
      )}
    </div>
  );
});

/** A brief welcome, not a loading gate: the interface is interactive immediately. */
export function ReachArrival() {
  const motion = useContext(MotionContext);
  const [show, setShow] = useState(() => {
    try {
      return sessionStorage.getItem("reach.arrival.v1") !== "seen";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    if (!show) return;
    try {
      sessionStorage.setItem("reach.arrival.v1", "seen");
    } catch {
      /* optional */
    }
    const timer = setTimeout(() => setShow(false), 1600);
    return () => clearTimeout(timer);
  }, [show]);
  if (!show || motion.reduced || !motion.enabled || motion.hidden) return null;
  return (
    <div className="reach-arrival" aria-hidden="true">
      <ReachMark />
      <span>reach</span>
      <i />
    </div>
  );
}

export function BrandCourier({ active = false }: { active?: boolean }) {
  const motion = useContext(MotionContext);
  return (
    <svg className="brand-courier" viewBox="0 0 40 52" aria-hidden="true">
      <CourierActor
        greeting
        playing={active && motion.enabled && !motion.reduced && !motion.hidden}
      />
    </svg>
  );
}
