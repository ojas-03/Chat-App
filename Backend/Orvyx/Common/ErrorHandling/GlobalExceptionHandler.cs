using Microsoft.AspNetCore.Diagnostics;

namespace Orvyx.Common.ErrorHandling;

/// <summary>
/// Turns exceptions into RFC 7807 ProblemDetails responses. Expected failures
/// (<see cref="AppException"/>) return their own message; anything else returns a generic 500
/// so internal details (SQL, stack traces, third-party errors) never reach the client.
/// </summary>
public sealed class GlobalExceptionHandler(
    IProblemDetailsService problemDetailsService,
    ILogger<GlobalExceptionHandler> logger) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(
        HttpContext httpContext, Exception exception, CancellationToken cancellationToken)
    {
        var (status, title, detail) = exception switch
        {
            AppException app => (app.StatusCode, app.Title, app.Message),
            BadHttpRequestException bad => (bad.StatusCode, "Bad Request", "The request was malformed or too large."),
            _ => (StatusCodes.Status500InternalServerError, "Internal Server Error", "An unexpected error occurred."),
        };

        if (exception is AppException { StatusCode: >= StatusCodes.Status500InternalServerError })
        {
            logger.LogWarning("{Method} {Path} failed: {Detail}",
                httpContext.Request.Method, httpContext.Request.Path, detail);
        }
        else if (status >= StatusCodes.Status500InternalServerError)
        {
            logger.LogError(exception, "Unhandled exception for {Method} {Path}",
                httpContext.Request.Method, httpContext.Request.Path);
        }

        httpContext.Response.StatusCode = status;
        return await problemDetailsService.TryWriteAsync(new ProblemDetailsContext
        {
            HttpContext = httpContext,
            Exception = exception,
            ProblemDetails = { Status = status, Title = title, Detail = detail, Type = (exception as AppException)?.ProblemType },
        });
    }
}
