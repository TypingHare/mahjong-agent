import { useEffect, useRef, useState } from "react";
export function Account({ name, tr, language, password, logout }) {
  const [open, O] = useState(false),
    [sub, S] = useState(false),
    ref = useRef(null),
    trigger = useRef(null);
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
        onClick={() => (open ? close() : O(true))}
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
