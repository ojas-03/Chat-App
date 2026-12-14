using Orvyx.Common;
using Orvyx.Models.DTOs;
using Orvyx.Services.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

namespace Orvyx.Hubs;

/// <summary>
/// Real-time channel. Clients send messages here; images are uploaded first through
/// POST /api/messages/images and sent by URL.
/// </summary>
[Authorize]
public sealed class ChatHub(IPresenceTracker presenceTracker, IMessageService messageService) : Hub<IChatClient>
{
    public const string Route = "/hubs/chat";

    public override async Task OnConnectedAsync()
    {
        var userId = Context.User!.GetUserId();

        if (await presenceTracker.TrackConnectionAsync(userId, Context.ConnectionId))
        {
            var partners = await GetPartnerIdsAsync(userId);
            await Clients.Users(partners).UserOnline(userId);
        }

        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        var userId = Context.User!.GetUserId();

        if (await presenceTracker.UntrackConnectionAsync(userId, Context.ConnectionId))
        {
            var partners = await GetPartnerIdsAsync(userId);
            await Clients.Users(partners).UserOffline(userId);
        }

        await base.OnDisconnectedAsync(exception);
    }

    /// <summary>Sends a message (text, an uploaded image URL, or both). Returns the stored message; it is also pushed via ReceiveMessage.</summary>
    public Task<MessageResponse> SendMessage(Guid receiverId, string? text, string? imageUrl) =>
        messageService.SendAsync(Context.User!.GetUserId(), receiverId, text, imageUrl, Context.ConnectionAborted);

    /// <summary>Returns which of the given users are online. Only chat partners' presence is visible.</summary>
    public async Task<IReadOnlyList<Guid>> GetOnlineUsers(Guid[] userIds)
    {
        if (userIds.Length > ValidationLimits.MaxPresenceQuerySize)
            throw new BadRequestException($"Query at most {ValidationLimits.MaxPresenceQuerySize} users at a time.");

        var partners = await messageService.GetConversationPartnerIdsAsync(
            Context.User!.GetUserId(), Context.ConnectionAborted);

        return await presenceTracker.GetOnlineAsync(userIds.Intersect(partners));
    }

    // Presence changes go only to people the user has talked to, not to every connected client.
    // CancellationToken.None: ConnectionAborted is already cancelled during disconnect.
    private async Task<IReadOnlyList<string>> GetPartnerIdsAsync(Guid userId) =>
        (await messageService.GetConversationPartnerIdsAsync(userId, CancellationToken.None))
        .Select(id => id.ToString())
        .ToList();
}
