using ChatApp.Common;
using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;

namespace ChatApp.Repositories.Interfaces;

public sealed record ConversationSummary(Guid PartnerId, DateTime LastMessageAt);

public interface IMessageRepository
{
    void Add(Message message);

    /// <summary>Messages between two users, newest first, strictly older than <paramref name="before"/>.</summary>
    Task<IReadOnlyList<MessageResponse>> GetConversationPageAsync(
        Guid userId, Guid otherUserId, MessageCursor? before, int take, CancellationToken cancellationToken);

    /// <summary>The user's chat partners, most recent conversation first.</summary>
    Task<IReadOnlyList<ConversationSummary>> GetConversationsAsync(
        Guid userId, DateTime? lastMessageBefore, int take, CancellationToken cancellationToken);

    /// <summary>Ids of everyone the user has exchanged messages with (most recent first, capped).</summary>
    Task<IReadOnlyList<Guid>> GetConversationPartnerIdsAsync(Guid userId, int max, CancellationToken cancellationToken);
}
