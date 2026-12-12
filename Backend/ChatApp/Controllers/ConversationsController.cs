using System.ComponentModel.DataAnnotations;
using ChatApp.Common;
using ChatApp.Models.DTOs;
using ChatApp.Services.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ChatApp.Controllers;

[Authorize]
[ApiController]
[Route("api/conversations")]
[Produces("application/json")]
public sealed class ConversationsController(IMessageService messageService) : ControllerBase
{
    /// <summary>The signed-in user's chats (the sidebar), most recent first.</summary>
    [HttpGet]
    [ProducesResponseType<PagedResponse<ConversationResponse>>(StatusCodes.Status200OK)]
    public Task<PagedResponse<ConversationResponse>> GetConversations(
        [FromQuery] string? cursor,
        [FromQuery, Range(1, ValidationLimits.MaxPageSize)] int limit = 20,
        CancellationToken cancellationToken = default) =>
        messageService.GetConversationsAsync(User.GetUserId(), cursor, limit, cancellationToken);
}
