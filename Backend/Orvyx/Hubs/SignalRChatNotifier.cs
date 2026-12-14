using Orvyx.Models.DTOs;
using Orvyx.Services.Interfaces;
using Microsoft.AspNetCore.SignalR;

namespace Orvyx.Hubs;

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

    public async Task BundlePublishedAsync(Guid userId, IReadOnlyCollection<Guid> recipients)
    {
        if (recipients.Count == 0)
            return;

        try
        {
            await hubContext.Clients
                .Users(recipients.Select(id => id.ToString()).ToList())
                .BundlePublished(userId);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Bundle-published notification for user {UserId} failed", userId);
        }
    }

    public async Task ResendRequestedAsync(IReadOnlyCollection<Guid> senderIds)
    {
        if (senderIds.Count == 0)
            return;

        try
        {
            await hubContext.Clients
                .Users(senderIds.Select(id => id.ToString()).ToList())
                .ResendRequested();
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Resend-requested notification failed");
        }
    }
}
