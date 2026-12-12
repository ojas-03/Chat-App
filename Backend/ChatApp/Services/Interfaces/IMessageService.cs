using ChatApp.Models.DTOs;

namespace ChatApp.Services.Interfaces;

public interface IMessageService
{
    /// <summary>Persists the message and pushes it in real time to both parties' connections.</summary>
    Task<MessageResponse> SendAsync(
        Guid senderId, Guid receiverId, string? text, IFormFile? image, CancellationToken cancellationToken);

    /// <summary>Messages between the two users, newest first.</summary>
    Task<PagedResponse<MessageResponse>> GetConversationAsync(
        Guid userId, Guid otherUserId, string? cursor, int limit, CancellationToken cancellationToken);

    Task<PagedResponse<ConversationResponse>> GetConversationsAsync(
        Guid userId, string? cursor, int limit, CancellationToken cancellationToken);

    Task<IReadOnlyList<Guid>> GetConversationPartnerIdsAsync(Guid userId, CancellationToken cancellationToken);
}
