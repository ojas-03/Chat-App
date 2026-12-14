using System.ComponentModel.DataAnnotations;
using Orvyx.Common;
using Orvyx.Models.DTOs;
using Orvyx.Services.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Orvyx.Controllers;

[Authorize]
[ApiController]
[Route("api/messages")]
[Produces("application/json")]
public sealed class MessagesController(IMessageService messageService, IImageStorage imageStorage) : ControllerBase
{
    /// <summary>Uploads a message image (multipart field <c>image</c>); send its URL as <c>imageUrl</c>.</summary>
    [HttpPost("images")]
    [Consumes("multipart/form-data")]
    [RequestSizeLimit(ValidationLimits.MaxRequestBodyBytes)]
    [ProducesResponseType<UploadedImageResponse>(StatusCodes.Status201Created)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status503ServiceUnavailable)]
    public async Task<ActionResult<UploadedImageResponse>> UploadImage(
        IFormFile image, CancellationToken cancellationToken)
    {
        var stored = await imageStorage.UploadAsync(
            image, $"{ImageFolders.Messages}/{User.GetUserId()}", cancellationToken);
        return StatusCode(StatusCodes.Status201Created, new UploadedImageResponse(stored.Url));
    }

    /// <summary>Messages with another user, newest first. Follow <c>nextCursor</c> for older ones.</summary>
    [HttpGet("{userId:guid}")]
    [ProducesResponseType<PagedResponse<MessageResponse>>(StatusCodes.Status200OK)]
    public Task<PagedResponse<MessageResponse>> GetMessages(
        Guid userId,
        [FromQuery] string? cursor,
        [FromQuery, Range(1, ValidationLimits.MaxPageSize)] int limit = 50,
        CancellationToken cancellationToken = default) =>
        messageService.GetConversationAsync(User.GetUserId(), userId, cursor, limit, cancellationToken);

    /// <summary>Sends text and/or an image already uploaded via POST /api/messages/images (multipart/form-data: text, imageUrl). Also delivered in real time over the hub.</summary>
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
            User.GetUserId(), receiverId, form.Text, form.ImageUrl, cancellationToken);
        return StatusCode(StatusCodes.Status201Created, message);
    }
}
