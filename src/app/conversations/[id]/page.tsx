import { ConversationWorkspace } from "@/components/conversation-workspace";

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <ConversationWorkspace id={id} />;
}
