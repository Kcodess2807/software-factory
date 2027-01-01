/** This person's own settings, and where the rest is set. */
import { Link } from "@tanstack/react-router";
import { SegmentedControl } from "../../components/ui/segmented-control.tsx";
import { useViewer } from "../../data/react.tsx";
import type { Scope } from "../../model/inbox.ts";
import { type Theme, usePrefs } from "../../theme/prefs.tsx";

export function SettingsScreen() {
  const { theme, setTheme, scope, setScope } = usePrefs();
  const viewer = useViewer();
  const team = viewer.mode === "team";
  return (
    <div className="sf-fv">
      <h2>Settings</h2>
      <dl className="sf-fl__settings">
        <div>
          <dt>Theme</dt>
          <dd>
            <SegmentedControl<Theme>
              aria-label="Theme"
              value={theme}
              onChange={setTheme}
              options={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
            />
          </dd>
        </div>
        <div>
          <dt>Runs to list</dt>
          <dd>
            <SegmentedControl<Scope>
              aria-label="Runs to list"
              value={scope}
              onChange={setScope}
              options={[
                { value: "team", label: "Everyone's" },
                { value: "mine", label: "Mine" },
              ]}
            />
          </dd>
        </div>
      </dl>
      <p className="sf-muted">Both are kept in this browser.</p>
      <p className="sf-fl__links">
        <Link to="/connections">Connections</Link>
        {team && <Link to="/notifications">Notifications</Link>}
        {team && <Link to="/team">Team</Link>}
        <Link to="/setup" search={{ tab: "yaml" }}>
          Factory configuration
        </Link>
      </p>
    </div>
  );
}
