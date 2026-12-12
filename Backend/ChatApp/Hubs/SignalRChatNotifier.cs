using ChatApp.Models.DTOs;
using ChatApp.Services.Interfaces;
using Microsoft.AspNetCore.SignalR;

namespace ChatApp.Hubs;

public sealed class SignalRChatNotifier(
    IHubContext<ChatHub, IChatClient> hubContext,
    ILogger<SignalRChatNotifier> logger) : IChatNotifier
{
    public async Task MessageCreatedAsync(MessageResponse message)
    {
        try
        {
            // Both parties, all devices: the sender's other devices stay in sync.
            await hubContext.Clients
                .Users([message.ReceiverId.ToString(), message.SenderId.ToString()])
                .ReceiveMessage(message);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Real-time delivery of message {MessageId} failed", message.Id);
        }
    }

    public async Task IdentityKeyChangedAsync(Guid userId, IReadOnlyCollection<Guid> recipients)
    {
        if (recipients.Count == 0)
            return;

        try
        {
            await hubContext.Clients
                .Users(recipients.Select(id => id.ToString()).ToList())
                .IdentityKeyChanged(userId);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Identity-key change notification for user {UserId} failed", userId);
        }
    }
}
