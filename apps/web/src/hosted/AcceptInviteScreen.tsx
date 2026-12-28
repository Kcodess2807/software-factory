import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import type { HostedClient, WorkspaceSummary } from "./client.ts";
import { useHostedAction } from "./context.tsx";

export function isInvitePath(path: string) {
  return path === "/invite" || path === "/invite/";
}

export default function AcceptInviteScreen({
  client,
  email,
  token,
  onAccepted,
  onSwitchAccount,
}: {
  client: HostedClient;
  email: string;
  token: string;
  onAccepted: (workspace: WorkspaceSummary) => void;
  onSwitchAccount: () => Promise<void>;
}) {
  const action = useHostedAction();
  return (
    <main className="sf-page sf-hosted-entry">
      <Card className="sf-card">
        <CardHeader>
          <h1 className="ui-crd__title">Join a workspace</h1>
          <p className="ui-crd__desc">
            You're signed in as <strong>{email}</strong>. Only the invited email address can accept.
          </p>
        </CardHeader>
        <CardContent>
          <div className="sf-hosted-actions">
            <Button
              variant="primary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  const { workspace } = await client.acceptInvitation(token);
                  onAccepted(workspace);
                })
              }
            >
              Accept invitation
            </Button>
            <Button
              variant="secondary"
              disabled={action.busy}
              onClick={() => void action.run(onSwitchAccount)}
            >
              Use another account
            </Button>
          </div>
          {action.error && (
            <p className="sf-hosted-error" role="alert">
              {action.error}
            </p>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
