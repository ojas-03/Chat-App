using System.ComponentModel.DataAnnotations;
using ChatApp.Common;
using ChatApp.Models.DTOs;
using ChatApp.Services.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ChatApp.Controllers;

[Authorize]
[ApiController]
[Route("api/messages")]
[Produces("application/json")]
public sealed class MessagesController(IMessageService messageService) : ControllerBase
{
    /// <summary>Messages with another user, newest first. Follow <c>nextCursor</c> for older ones.</summary>
    [HttpGet("{userId:guid}")]
    [ProducesResponseType<PagedResponse<MessageResponse>>(StatusCodes.Status200OK)]
    public Task<PagedResponse<MessageResponse>> GetMessages(
        Guid userId,
        [FromQuery] string? cursor,
        [FromQuery, Range(1, ValidationLimits.MaxPageSize)] int limit = 50,
        CancellationToken cancellationToken = default) =>
        messageService.GetConversationAsync(User.GetUserId(), userId, cursor, limit, cancellationToken);

    /// <summary>Sends text and/or an image (multipart/form-data). Also delivered in real time over the hub.</summary>
    [HttpPost("{receiverId:guid}")]
    [Consumes("multipart/form-data")]
    [RequestSizeLimit(ValidationLimits.MaxRequestBodyBytes)]
    [ProducesResponseType<MessageResponse>(StatusCodes.Status201Created)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<ActionResult<MessageResponse>> SendMessage(
        Guid receiverId, [FromForm] SendMessageForm form, CancellationToken cancellationToken)
    {
        var message = await messageService.SendAsync(
            User.GetUserId(), receiverId, form.Text, form.Image, cancellationToken);
        return StatusCode(StatusCodes.Status201Created, message);
    }
}
