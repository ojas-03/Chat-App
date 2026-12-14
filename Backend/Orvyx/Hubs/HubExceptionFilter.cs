using Orvyx.Common;
using Microsoft.AspNetCore.SignalR;

namespace Orvyx.Hubs;

/// <summary>
/// Hub counterpart of the global exception handler: expected errors reach the client with their
/// message, anything else is logged and reported generically.
/// </summary>
public sealed class HubExceptionFilter(ILogger<HubExceptionFilter> logger) : IHubFilter
{
    public async ValueTask<object?> InvokeMethodAsync(
        HubInvocationContext invocationContext, Func<HubInvocationContext, ValueTask<object?>> next)
    {
        try
        {
            return await next(invocationContext);
        }
        catch (AppException ex)
        {
            throw new HubException(ex.ProblemType is null ? ex.Message : $"{ex.ProblemType}: {ex.Message}");
        }
        catch (Exception ex) when (ex is not HubException)
        {
            logger.LogError(ex, "Unhandled exception in hub method {Method}", invocationContext.HubMethodName);
            throw new HubException("An unexpected error occurred.");
        }
    }
}
