import { useEffect, useRef, useState } from "react";
import { CHANNELS, getVolumes, setVolume } from "./table-sound";

/** The name of each volume slider, in English and Chinese. */
const VOLUME_LABELS = {
  music: ["Music", "音乐"],
  effects: ["Effects", "音效"],
  voice: ["Calls", "口播"],
};
export function Account({ name, tr, language, password, logout }) {
  const [open, O] = useState(false),
    [sub, S] = useState(false),
    ref = useRef(null),
    trigger = useRef(null),
    // The position of each volume slider, 0–1. Read when the menu opens.
    [volumes, setVolumes] = useState(null);
  function close() {
    O(false);
    S(false);
  }
  useEffect(() => {
    if (!open) return;
    const outside = (e) => {
      if (!ref.current.contains(e.target)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <div
      className="account"
      ref={ref}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          close();
          trigger.current.focus();
        }
      }}
    >
      <button
        className="account-trigger"
        ref={trigger}
        aria-expanded={open}
        onClick={() => {
          if (open) return close();
          setVolumes(getVolumes());
          O(true);
        }}
      >
        <span className="account-initial" aria-hidden="true">
          {name[0].toUpperCase()}
        </span>
        {name}
      </button>
      {open && (
        <div className="dropdown">
          <button
            onClick={() => {
              close();
              password();
            }}
          >
            {tr("Change password", "修改密码")}
          </button>
          <div onMouseEnter={() => S(true)} onMouseLeave={() => S(false)}>
            <button aria-expanded={sub} onClick={() => S(true)}>
              {tr("Language", "语言")} ›
            </button>
            {sub && (
              <div className="languages">
                {["English", "简体中文"].map((label, i) => (
                  <button
                    key={label}
                    onClick={() => {
                      language(Boolean(i));
                      close();
                      trigger.current.focus();
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <fieldset className="volumes">
            <legend>{tr("Volume", "音量")}</legend>
            {CHANNELS.map((channel) => (
              <label key={channel}>
                {tr(...VOLUME_LABELS[channel])}
                <input
                  type="range"
                  min="0"
                  max="100"
                  step="5"
                  value={Math.round(volumes[channel] * 100)}
                  onChange={(e) => {
                    const value = e.target.value / 100;
                    setVolume(channel, value);
                    setVolumes((old) => ({ ...old, [channel]: value }));
                  }}
                />
                <output>{Math.round(volumes[channel] * 100)}</output>
              </label>
            ))}
            <small>
              {tr(
                "The spoken calls are a computer voice.",
                "口播是电脑合成的声音。",
              )}
            </small>
            <small>
              {tr("Music: ", "音乐：")}
              <a href="http://peritune.com" target="_blank" rel="noreferrer">
                Folk Chinese · PeriTune
              </a>{" "}
              (
              <a
                href="https://creativecommons.org/licenses/by/3.0/"
                target="_blank"
                rel="noreferrer"
              >
                CC BY 3.0
              </a>
              )
            </small>
          </fieldset>
          <button
            onClick={() => {
              close();
              logout();
            }}
          >
            {tr("Sign out", "退出登录")}
          </button>
        </div>
      )}
    </div>
  );
}
