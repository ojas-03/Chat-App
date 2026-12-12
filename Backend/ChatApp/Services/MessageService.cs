using ChatApp.Common;
using ChatApp.Models;
using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;
using ChatApp.Repositories.Interfaces;
using ChatApp.Services.Interfaces;

namespace ChatApp.Services;

public sealed class MessageService(
    IMessageRepository messages,
    IUserRepository users,
    IUnitOfWork unitOfWork,
    IImageStorage imageStorage,
    IChatNotifier notifier) : IMessageService
{
    /// <summary>Upper bound on partners notified about presence or key changes.</summary>
    private const int MaxPartners = 1000;

    public async Task<MessageResponse> SendAsync(
        Guid senderId, Guid receiverId, string? text, IFormFile? image, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(text))
            text = null;

        if (senderId == receiverId)
            throw new BadRequestException("You cannot send a message to yourself.");
        if (text is null && image is null)
            throw new BadRequestException("A message must contain text or an image.");
        if (text?.Length > ValidationLimits.MessageTextMaxLength)
        {
            throw new BadRequestException(
                $"Message text must not exceed {ValidationLimits.MessageTextMaxLength} characters.");
        }
        if (!await users.ExistsAsync(receiverId, cancellationToken))
            throw new NotFoundException("Recipient not found.");

        var uploaded = image is null
            ? null
            : await imageStorage.UploadAsync(image, ImageFolders.Messages, cancellationToken);

        var message = new Message
        {
            Id = Guid.CreateVersion7(),
            SenderId = senderId,
            ReceiverId = receiverId,
            Text = text,
            ImageUrl = uploaded?.Url,
        };
        messages.Add(message);

        try
        {
            await unitOfWork.SaveChangesAsync(cancellationToken);
        }
        catch when (uploaded is not null)
        {
            await imageStorage.TryDeleteAsync(uploaded.PublicId, CancellationToken.None);
            throw;
        }

        var response = message.ToResponse();
        await notifier.MessageCreatedAsync(response);
        return response;
    }

    public async Task<PagedResponse<MessageResponse>> GetConversationAsync(
        Guid userId, Guid otherUserId, string? cursor, int limit, CancellationToken cancellationToken)
    {
        limit = Math.Clamp(limit, 1, ValidationLimits.MaxPageSize);
        var before = MessageCursor.Parse(cursor);

        // Fetch one extra row to learn whether another page exists.
        var rows = await messages.GetConversationPageAsync(userId, otherUserId, before, limit + 1, cancellationToken);
        var page = rows.Take(limit).ToList();
        var next = rows.Count > limit ? new MessageCursor(page[^1].CreatedAt, page[^1].Id).Encode() : null;

        return new PagedResponse<MessageResponse>(page, next);
    }

    public async Task<PagedResponse<ConversationResponse>> GetConversationsAsync(
        Guid userId, string? cursor, int limit, CancellationToken cancellationToken)
    {
        limit = Math.Clamp(limit, 1, ValidationLimits.MaxPageSize);
        var before = TimestampCursor.Parse(cursor);

        var rows = await messages.GetConversationsAsync(userId, before?.Value, limit + 1, cancellationToken);
        var page = rows.Take(limit).ToList();

        var partnerIds = page.ConvertAll(c => c.PartnerId);
        var summaries = (await users.GetSummariesAsync(partnerIds, cancellationToken)).ToDictionary(u => u.Id);

        var items = page
            .Where(c => summaries.ContainsKey(c.PartnerId))
            .Select(c => new ConversationResponse(summaries[c.PartnerId], c.LastMessageAt))
            .ToList();
        var next = rows.Count > limit ? new TimestampCursor(page[^1].LastMessageAt).Encode() : null;

        return new PagedResponse<ConversationResponse>(items, next);
    }

    public Task<IReadOnlyList<Guid>> GetConversationPartnerIdsAsync(Guid userId, CancellationToken cancellationToken) =>
        messages.GetConversationPartnerIdsAsync(userId, MaxPartners, cancellationToken);
}
